import { z } from "zod";
import {
  resolveFetch,
  SearchAttemptOutcomeSchema,
  SearchEngineNameSchema,
  SearchHitSchema,
  type SearchAttemptOutcome,
  type SearchEngineName,
  type SearchHit,
} from "../contracts/index.js";
import { DEFAULT_ENGINES, runEngineQuery } from "./engines.js";
import {
  RELAY_SIGNATURE_HEADER,
  RELAY_TIMESTAMP_HEADER,
  signRelayRequest,
} from "./relay-auth.js";

/**
 * Optional cross-isolate coordinator (backed by Cloudflare Durable Objects in production)
 * sharing search engine and relay circuit breakers and pacing slots across concurrent Workers.
 */
export interface SearchCoordinatorPort {
  getCooldowns(keys: readonly string[]): Promise<Record<string, number>>;
  recordOutcome(
    key: string,
    ok: boolean,
    severe?: boolean,
    cooldownMs?: number,
  ): Promise<void>;
  reservePacingSlot(engine: SearchEngineName, minIntervalMs: number): Promise<number>;
}

export interface SearchQueryOptions {
  readonly maxResults?: number;
  readonly region?: string;
  readonly preferredEngine?: SearchEngineName;
  readonly engines?: readonly SearchEngineName[];
}

export interface SearchQueryResult {
  readonly ok: boolean;
  readonly query: string;
  readonly results: SearchHit[];
  readonly engineUsed?: SearchEngineName;
  readonly relayId: string;
  readonly verifiedEmpty: boolean;
  readonly attempts: SearchAttemptOutcome[];
  readonly fromCache: boolean;
}

export interface SearchPort {
  search(query: string, opts?: SearchQueryOptions): Promise<SearchQueryResult>;
  hasHealthyEngine?(engines?: readonly SearchEngineName[]): boolean;
}

export interface RelayHealth {
  consecutiveFailures: number;
  degradedUntilMs: number;
  successCount: number;
  failureCount: number;
}

const RelayWireResponseSchema = z.object({
  ok: z.boolean(),
  results: z.array(SearchHitSchema).default([]),
  engineUsed: SearchEngineNameSchema.optional(),
  verifiedEmpty: z.boolean().default(false),
  relayId: z.string().default("remote-relay"),
  attempts: z.array(SearchAttemptOutcomeSchema).default([]),
});

export interface SearchRouterConfig {
  /** Multi-region owned search relays (Vercel regional functions, Cloudflare Workers, Deno Deploy, or Fly.io). */
  readonly relayUrls: readonly string[];
  readonly relaySecret?: string;
  /** Optional Vercel Deployment Protection bypass secret sent as `x-vercel-protection-bypass`. */
  readonly vercelProtectionBypass?: string;
  /** Optional cross-isolate circuit breaker and pacing coordinator (Cloudflare Durable Object). */
  readonly coordinator?: SearchCoordinatorPort;
  /** Fall back to direct owned multi-engine search when no relays are configured or all fail. */
  readonly allowDirectFallback?: boolean;
  /** Minimum polite interval (ms) between consecutive direct requests to the same search engine. */
  readonly minDirectIntervalMs?: number;
  readonly cooldownMs?: number;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

function compactNewsFallbackQuery(query: string): string {
  const cleaned = query
    .replace(/(?:^|\s)-?(?:site|filetype|ext|intitle|inurl):(?:"[^"]+"|\S+)/gi, " ")
    .replace(/["()]/g, " ")
    .replace(/\b(?:OR|AND)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const words = cleaned.split(" ").filter((w) => w.length >= 2);
  return words.slice(0, 4).join(" ") || query;
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Zero-AWS, zero-paid-search-API multi-region search router with per-relay and per-engine
 * circuit breaking, polite per-engine pacing, in-flight coalescing, and bounded TTL caching.
 */
export class SearchRouter implements SearchPort {
  private readonly relayUrls: readonly string[];
  private readonly relaySecret: string | undefined;
  private readonly vercelProtectionBypass: string | undefined;
  private readonly coordinator: SearchCoordinatorPort | undefined;
  private readonly allowDirectFallback: boolean;
  private readonly minDirectIntervalMs: number;
  private readonly cooldownMs: number;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly health = new Map<string, RelayHealth>();
  private readonly engineHealth = new Map<SearchEngineName, RelayHealth>();
  private readonly enginePacerTail = new Map<SearchEngineName, Promise<void>>();
  private readonly engineLastCallMs = new Map<SearchEngineName, number>();
  private readonly queryCache = new Map<string, { readonly result: SearchQueryResult; readonly storedAtMs: number }>();
  private readonly inFlight = new Map<string, Promise<SearchQueryResult>>();
  private rrIndex = 0;

  private static readonly MAX_QUERY_CACHE_ENTRIES = 500;
  private static readonly QUERY_CACHE_TTL_MS = 5 * 60_000;

  private getCachedQuery(cacheKey: string): SearchQueryResult | undefined {
    const entry = this.queryCache.get(cacheKey);
    if (!entry) return undefined;
    if (Date.now() - entry.storedAtMs > SearchRouter.QUERY_CACHE_TTL_MS) {
      this.queryCache.delete(cacheKey);
      return undefined;
    }
    return entry.result;
  }

  private setCachedQuery(cacheKey: string, result: SearchQueryResult): void {
    if (this.queryCache.size >= SearchRouter.MAX_QUERY_CACHE_ENTRIES) {
      const oldestKey = this.queryCache.keys().next().value;
      if (oldestKey !== undefined) this.queryCache.delete(oldestKey);
    }
    this.queryCache.set(cacheKey, { result, storedAtMs: Date.now() });
  }

  constructor(config: SearchRouterConfig) {
    this.relayUrls = config.relayUrls.map((u) => u.trim()).filter(Boolean);
    this.relaySecret = config.relaySecret;
    this.vercelProtectionBypass = config.vercelProtectionBypass?.trim() || undefined;
    this.coordinator = config.coordinator;
    this.allowDirectFallback = config.allowDirectFallback ?? true;
    this.minDirectIntervalMs = config.minDirectIntervalMs ?? (config.fetchImpl ? 0 : 400);
    this.cooldownMs = config.cooldownMs ?? 60_000;
    this.timeoutMs = config.timeoutMs ?? 14_000;
    this.fetchImpl = resolveFetch(config.fetchImpl);
  }

  private getHealth(relayUrl: string): RelayHealth {
    let h = this.health.get(relayUrl);
    if (!h) {
      h = { consecutiveFailures: 0, degradedUntilMs: 0, successCount: 0, failureCount: 0 };
      this.health.set(relayUrl, h);
    }
    return h;
  }

  private getEngineHealth(engine: SearchEngineName): RelayHealth {
    let h = this.engineHealth.get(engine);
    if (!h) {
      h = { consecutiveFailures: 0, degradedUntilMs: 0, successCount: 0, failureCount: 0 };
      this.engineHealth.set(engine, h);
    }
    return h;
  }

  private markSuccess(relayUrl: string): void {
    const h = this.getHealth(relayUrl);
    h.consecutiveFailures = 0;
    h.degradedUntilMs = 0;
    h.successCount += 1;
    void this.coordinator?.recordOutcome(`relay:${relayUrl}`, true, false, this.cooldownMs).catch(() => {});
  }

  private markFailure(relayUrl: string, severe: boolean): void {
    const h = this.getHealth(relayUrl);
    h.consecutiveFailures += 1;
    h.failureCount += 1;
    if (severe || h.consecutiveFailures >= 2) {
      const backoff = Math.min(this.cooldownMs * h.consecutiveFailures, 300_000);
      h.degradedUntilMs = Date.now() + backoff;
    }
    void this.coordinator?.recordOutcome(`relay:${relayUrl}`, false, severe, this.cooldownMs).catch(() => {});
  }

  private markEngineSuccess(engine: SearchEngineName): void {
    const h = this.getEngineHealth(engine);
    h.consecutiveFailures = 0;
    h.degradedUntilMs = 0;
    h.successCount += 1;
    void this.coordinator?.recordOutcome(`engine:${engine}`, true, false, this.cooldownMs).catch(() => {});
  }

  private markEngineFailure(engine: SearchEngineName, severe: boolean): void {
    const h = this.getEngineHealth(engine);
    h.consecutiveFailures += 1;
    h.failureCount += 1;
    if (severe || h.consecutiveFailures >= 2) {
      const backoff = Math.min(this.cooldownMs * h.consecutiveFailures, 300_000);
      h.degradedUntilMs = Date.now() + backoff;
    }
    void this.coordinator?.recordOutcome(`engine:${engine}`, false, severe, this.cooldownMs).catch(() => {});
  }

  private selectRelayOrder(): string[] {
    if (this.relayUrls.length === 0) return [];
    const now = Date.now();
    const healthy: string[] = [];
    const cooling: string[] = [];

    for (let i = 0; i < this.relayUrls.length; i += 1) {
      const idx = (this.rrIndex + i) % this.relayUrls.length;
      const url = this.relayUrls[idx];
      if (!url) continue;
      const h = this.getHealth(url);
      if (h.degradedUntilMs <= now) {
        healthy.push(url);
      } else {
        cooling.push(url);
      }
    }
    this.rrIndex = (this.rrIndex + 1) % this.relayUrls.length;
    return healthy.length > 0 ? healthy : cooling;
  }

  private selectDirectEngineOrder(
    preferredEngine?: SearchEngineName,
    engines?: readonly SearchEngineName[],
  ): SearchEngineName[] {
    const base = engines?.length ? [...engines] : [...DEFAULT_ENGINES];
    const requested = preferredEngine
      ? [preferredEngine, ...base.filter((e) => e !== preferredEngine)]
      : base;
    const now = Date.now();
    const healthy: SearchEngineName[] = [];
    const cooling: SearchEngineName[] = [];
    for (const engine of requested) {
      const h = this.getEngineHealth(engine);
      if (h.degradedUntilMs <= now) {
        healthy.push(engine);
      } else {
        cooling.push(engine);
      }
    }
    // Skip engines currently on cooldown whenever healthy engines are available;
    // when all engines are cooling, retry those expiring soonest first.
    if (healthy.length > 0) return healthy;
    return cooling
      .sort((a, b) => this.getEngineHealth(a).degradedUntilMs - this.getEngineHealth(b).degradedUntilMs)
      .slice(0, 2);
  }

  private async paceDirectEngine(engine: SearchEngineName): Promise<void> {
    if (this.minDirectIntervalMs <= 0) return;
    const engineMinMs =
      engine === "ddg_html" || engine === "ddg"
        ? Math.max(this.minDirectIntervalMs, 1_100)
        : this.minDirectIntervalMs;
    if (this.coordinator) {
      try {
        const waitMs = await this.coordinator.reservePacingSlot(engine, engineMinMs);
        if (waitMs > 0) {
          await sleep(Math.min(waitMs, 4_000));
        }
        return;
      } catch {
        // Fall through to isolate-local pacer
      }
    }
    const prev = this.enginePacerTail.get(engine) ?? Promise.resolve();
    const next = prev.then(async () => {
      const last = this.engineLastCallMs.get(engine) ?? 0;
      const waitMs = Math.max(0, last + engineMinMs - Date.now());
      if (waitMs > 0) {
        await sleep(waitMs);
      }
      this.engineLastCallMs.set(engine, Date.now());
    });
    this.enginePacerTail.set(
      engine,
      next.catch(() => {}),
    );
    await next;
  }

  hasHealthyEngine(engines: readonly SearchEngineName[] = DEFAULT_ENGINES): boolean {
    const now = Date.now();
    if (this.relayUrls.some((url) => this.getHealth(url).degradedUntilMs <= now)) {
      return true;
    }
    if (!this.allowDirectFallback) return false;
    const requested = engines.length > 0 ? engines : DEFAULT_ENGINES;
    return requested.some((engine) => this.getEngineHealth(engine).degradedUntilMs <= now);
  }

  getHealthSnapshot(): Record<string, RelayHealth> {
    const out: Record<string, RelayHealth> = {};
    for (const url of this.relayUrls) {
      out[url] = { ...this.getHealth(url) };
    }
    for (const [engine, h] of this.engineHealth.entries()) {
      out[`direct:${engine}`] = { ...h };
    }
    return out;
  }

  async search(query: string, opts: SearchQueryOptions = {}): Promise<SearchQueryResult> {
    const cleanedQuery = query.replace(/\s+/g, " ").trim();
    const enginesKey = opts.engines?.join(",") ?? "";
    const cacheKey = `${cleanedQuery.toLowerCase()}|${opts.region ?? "us-en"}|${opts.maxResults ?? 10}|${opts.preferredEngine ?? ""}|${enginesKey}`;
    const cached = this.getCachedQuery(cacheKey);
    if (cached) {
      return { ...cached, fromCache: true };
    }

    const pending = this.inFlight.get(cacheKey);
    if (pending) {
      const shared = await pending;
      return { ...shared, fromCache: true };
    }

    const runPromise = this.executeSearch(cleanedQuery, opts, cacheKey);
    this.inFlight.set(cacheKey, runPromise);
    try {
      return await runPromise;
    } finally {
      this.inFlight.delete(cacheKey);
    }
  }

  private async syncCoordinatorCooldowns(keys: readonly string[]): Promise<void> {
    if (!this.coordinator || keys.length === 0) return;
    try {
      const remote = await this.coordinator.getCooldowns(keys);
      for (const [k, untilMs] of Object.entries(remote)) {
        if (!Number.isFinite(untilMs)) continue;
        if (k.startsWith("relay:")) {
          const url = k.slice("relay:".length);
          const h = this.getHealth(url);
          if (untilMs > h.degradedUntilMs) h.degradedUntilMs = untilMs;
        } else if (k.startsWith("engine:")) {
          const engine = k.slice("engine:".length) as SearchEngineName;
          const h = this.getEngineHealth(engine);
          if (untilMs > h.degradedUntilMs) h.degradedUntilMs = untilMs;
        }
      }
    } catch {
      // Non-fatal: continue with local isolate cooldowns
    }
  }

  private async executeSearch(
    cleanedQuery: string,
    opts: SearchQueryOptions,
    cacheKey: string,
  ): Promise<SearchQueryResult> {
    const allAttempts: SearchAttemptOutcome[] = [];

    if (this.relayUrls.length > 0) {
      await this.syncCoordinatorCooldowns(this.relayUrls.map((u) => `relay:${u}`));
    }

    const rawBody = JSON.stringify({
      query: cleanedQuery,
      engine: opts.preferredEngine,
      maxResults: opts.maxResults ?? 10,
      region: opts.region ?? "us-en",
    });

    for (const relayUrl of this.selectRelayOrder()) {
      const started = Date.now();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      try {
        const headers: Record<string, string> = {
          "Content-Type": "application/json",
        };
        if (this.relaySecret) {
          const signed = await signRelayRequest(this.relaySecret, rawBody);
          headers[RELAY_TIMESTAMP_HEADER] = signed.timestamp;
          headers[RELAY_SIGNATURE_HEADER] = signed.signature;
        }
        if (this.vercelProtectionBypass) {
          headers["x-vercel-protection-bypass"] = this.vercelProtectionBypass;
        }
        const res = await this.fetchImpl(relayUrl, {
          method: "POST",
          headers,
          body: rawBody,
          signal: controller.signal,
        });

        if (!res.ok) {
          this.markFailure(relayUrl, res.status === 401 || res.status === 403 || res.status === 429);
          allAttempts.push({
            kind: "http_error",
            engine: opts.preferredEngine ?? "bing",
            relayId: relayUrl,
            statusCode: res.status,
            latencyMs: Date.now() - started,
          });
          continue;
        }

        const parsed = RelayWireResponseSchema.safeParse(await res.json());
        if (!parsed.success) {
          this.markFailure(relayUrl, false);
          allAttempts.push({
            kind: "network_error",
            engine: opts.preferredEngine ?? "bing",
            relayId: relayUrl,
            message: "Invalid relay response schema",
            latencyMs: Date.now() - started,
          });
          continue;
        }

        allAttempts.push(...parsed.data.attempts);
        if (parsed.data.ok) {
          this.markSuccess(relayUrl);
          const finalRes: SearchQueryResult = {
            ok: true,
            query: cleanedQuery,
            results: parsed.data.results,
            engineUsed: parsed.data.engineUsed,
            relayId: parsed.data.relayId,
            verifiedEmpty: parsed.data.verifiedEmpty,
            attempts: allAttempts,
            fromCache: false,
          };
          this.setCachedQuery(cacheKey, finalRes);
          return finalRes;
        }

        const hitChallenge = parsed.data.attempts.some((a) => a.kind === "challenge");
        this.markFailure(relayUrl, hitChallenge);
      } catch (err) {
        this.markFailure(relayUrl, false);
        allAttempts.push({
          kind: "network_error",
          engine: opts.preferredEngine ?? "bing",
          relayId: relayUrl,
          message: err instanceof Error ? err.message : String(err),
          latencyMs: Date.now() - started,
        });
      } finally {
        clearTimeout(timer);
      }
    }

    if (this.allowDirectFallback) {
      const candidateEngines = opts.engines?.length ? opts.engines : DEFAULT_ENGINES;
      await this.syncCoordinatorCooldowns(candidateEngines.map((e) => `engine:${e}`));
      const order = this.selectDirectEngineOrder(opts.preferredEngine, opts.engines);
      const maxResults = opts.maxResults ?? 10;
      let firstVerifiedEmpty: SearchEngineName | undefined;

      for (const engine of order) {
        await this.paceDirectEngine(engine);
        const isNewsFallback =
          (engine === "bing_news" || engine === "google_news") &&
          opts.preferredEngine !== engine &&
          !opts.engines?.includes(engine);
        const engineQuery = isNewsFallback
          ? compactNewsFallbackQuery(cleanedQuery)
          : cleanedQuery;
        const outcome = await runEngineQuery({
          query: engineQuery,
          engine,
          relayId: "direct-owned",
          maxResults,
          region: opts.region,
          timeoutMs: Math.min(this.timeoutMs, 6_000),
          fetchImpl: this.fetchImpl,
        });
        allAttempts.push(outcome);

        if (outcome.kind === "ok") {
          this.markEngineSuccess(engine);
          const seen = new Set<string>();
          const deduped = outcome.results.filter((hit) => {
            if (seen.has(hit.url)) return false;
            seen.add(hit.url);
            return true;
          });
          if (deduped.length > 0) {
            const finalRes: SearchQueryResult = {
              ok: true,
              query: cleanedQuery,
              results: deduped.slice(0, maxResults),
              engineUsed: engine,
              relayId: "direct-owned",
              verifiedEmpty: false,
              attempts: allAttempts,
              fromCache: false,
            };
            this.setCachedQuery(cacheKey, finalRes);
            return finalRes;
          }
          firstVerifiedEmpty = firstVerifiedEmpty ?? engine;
          continue;
        }

        const isDdgSoft202 =
          (engine === "ddg_html" || engine === "ddg") &&
          outcome.kind === "http_error" &&
          outcome.statusCode === 202;
        if (isDdgSoft202) {
          const h = this.getEngineHealth(engine);
          h.consecutiveFailures += 1;
          h.failureCount += 1;
          if (h.consecutiveFailures >= 3) {
            h.degradedUntilMs = Date.now() + Math.min(this.cooldownMs, 12_000);
          }
          continue;
        }

        const severe =
          outcome.kind === "challenge" ||
          outcome.kind === "network_error" ||
          (outcome.kind === "http_error" &&
            (outcome.statusCode === 403 ||
              outcome.statusCode === 404 ||
              outcome.statusCode === 429 ||
              outcome.statusCode >= 500));
        this.markEngineFailure(engine, severe);
      }

      if (firstVerifiedEmpty) {
        const emptyRes: SearchQueryResult = {
          ok: true,
          query: cleanedQuery,
          results: [],
          engineUsed: firstVerifiedEmpty,
          relayId: "direct-owned",
          verifiedEmpty: true,
          attempts: allAttempts,
          fromCache: false,
        };
        this.setCachedQuery(cacheKey, emptyRes);
        return emptyRes;
      }
    }

    return {
      ok: false,
      query: cleanedQuery,
      results: [],
      relayId: "none",
      verifiedEmpty: false,
      attempts: allAttempts,
      fromCache: false,
    };
  }
}
