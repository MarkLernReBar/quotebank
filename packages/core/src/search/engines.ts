import {
  resolveFetch,
  type SearchAttemptOutcome,
  type SearchEngineName,
  type SearchHit,
} from "../contracts/index.js";
import {
  detectChallengeSignals,
  detectHardChallengeSignals,
  hasExplicitNoResultsMarker,
  isDecoySerp,
  parseSearchHtml,
} from "./parsers.js";

export const DEFAULT_ENGINES: readonly SearchEngineName[] = [
  "ddg_html",
  "ddg",
  "bing",
  "yahoo",
  "aol",
  "bing_news",
  "google_news",
];

const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36";

const FIREFOX_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:133.0) Gecko/20100101 Firefox/133.0";

export interface EngineFetchOptions {
  readonly query: string;
  readonly engine: SearchEngineName;
  readonly relayId: string;
  readonly maxResults?: number;
  readonly region?: string;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

function splitRegion(region: string): { country: string; language: string } {
  const parts = region.toLowerCase().split("-");
  if (parts.length === 2 && parts[0] && parts[1]) {
    return { country: parts[0].toUpperCase(), language: parts[1] };
  }
  return { country: "US", language: "en" };
}

function buildEngineRequest(
  engine: SearchEngineName,
  query: string,
  region: string,
): { url: string; init: RequestInit } {
  const baseHeaders: Record<string, string> = {
    "User-Agent": DEFAULT_USER_AGENT,
    Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
  };

  const firefoxHeaders: Record<string, string> = {
    "User-Agent": FIREFOX_USER_AGENT,
    Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
  };

  switch (engine) {
    case "ddg_html": {
      const params = new URLSearchParams({ q: query });
      return {
        url: `https://html.duckduckgo.com/html/?${params.toString()}`,
        init: { method: "GET", headers: firefoxHeaders },
      };
    }
    case "ddg": {
      const params = new URLSearchParams({ q: query });
      return {
        url: `https://lite.duckduckgo.com/lite/?${params.toString()}`,
        init: { method: "GET", headers: firefoxHeaders },
      };
    }
    case "bing": {
      const { country, language } = splitRegion(region);
      const params = new URLSearchParams({
        q: query,
        cc: country,
        mkt: `${language}-${country}`,
        setlang: language,
      });
      return {
        url: `https://www.bing.com/search?${params.toString()}`,
        init: { method: "GET", headers: baseHeaders },
      };
    }
    case "bing_news": {
      const params = new URLSearchParams({
        q: query,
        format: "rss",
      });
      return {
        url: `https://www.bing.com/news/search?${params.toString()}`,
        init: { method: "GET", headers: baseHeaders },
      };
    }
    case "google_news": {
      const params = new URLSearchParams({
        q: query,
        hl: "en-US",
        gl: "US",
        ceid: "US:en",
      });
      return {
        url: `https://news.google.com/rss/search?${params.toString()}`,
        init: { method: "GET", headers: baseHeaders },
      };
    }
    case "yahoo": {
      const params = new URLSearchParams({ p: query });
      return {
        url: `https://search.yahoo.com/search?${params.toString()}`,
        init: { method: "GET", headers: baseHeaders },
      };
    }
    case "aol": {
      const params = new URLSearchParams({ q: query });
      return {
        url: `https://search.aol.com/aol/search?${params.toString()}`,
        init: { method: "GET", headers: baseHeaders },
      };
    }
    default: {
      const _exhaustive: never = engine;
      throw new Error(`Unsupported search engine: ${String(_exhaustive)}`);
    }
  }
}

export async function runEngineQuery(
  opts: EngineFetchOptions,
): Promise<SearchAttemptOutcome> {
  const started = Date.now();
  const fetchFn = resolveFetch(opts.fetchImpl);
  const maxResults = opts.maxResults ?? 10;
  const region = opts.region ?? "us-en";
  const timeoutMs = opts.timeoutMs ?? 12_000;

  const { url, init } = buildEngineRequest(opts.engine, opts.query, region);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetchFn(url, {
      ...init,
      signal: controller.signal,
      redirect: "follow",
    });
    const latencyMs = Date.now() - started;

    if (res.status !== 200) {
      return {
        kind: "http_error",
        engine: opts.engine,
        relayId: opts.relayId,
        statusCode: res.status,
        latencyMs,
      };
    }

    const html = await res.text();
    const hardSignals = detectHardChallengeSignals(html);
    const parsed = hardSignals.length === 0 ? parseSearchHtml(opts.engine, html, maxResults) : [];
    if (hardSignals.length > 0 || parsed.length === 0) {
      const challengeSignals = detectChallengeSignals(html);
      if (challengeSignals.length > 0) {
        return {
          kind: "challenge",
          engine: opts.engine,
          relayId: opts.relayId,
          signals: challengeSignals,
          latencyMs,
        };
      }
    }

    if (parsed.length > 0 && (opts.engine === "bing" || opts.engine === "yahoo" || opts.engine === "aol")) {
      if (isDecoySerp(opts.query, parsed)) {
        return {
          kind: "unverified_empty",
          engine: opts.engine,
          relayId: opts.relayId,
          reason: "first_word_decoy_serp",
          latencyMs,
        };
      }
    }

    if (parsed.length === 0) {
      if (hasExplicitNoResultsMarker(opts.engine, html)) {
        return {
          kind: "ok",
          engine: opts.engine,
          relayId: opts.relayId,
          results: [],
          verifiedEmpty: true,
          latencyMs,
        };
      }
      return {
        kind: "unverified_empty",
        engine: opts.engine,
        relayId: opts.relayId,
        reason: "zero_results_without_explicit_no_results_marker",
        latencyMs,
      };
    }

    return {
      kind: "ok",
      engine: opts.engine,
      relayId: opts.relayId,
      results: parsed,
      verifiedEmpty: false,
      latencyMs,
    };
  } catch (err) {
    return {
      kind: "network_error",
      engine: opts.engine,
      relayId: opts.relayId,
      message: err instanceof Error ? err.message : String(err),
      latencyMs: Date.now() - started,
    };
  } finally {
    clearTimeout(timer);
  }
}

export interface RelaySearchResponse {
  readonly ok: boolean;
  readonly results: SearchHit[];
  readonly engineUsed?: SearchEngineName;
  readonly verifiedEmpty: boolean;
  readonly relayId: string;
  readonly attempts: SearchAttemptOutcome[];
}

export async function executeRelaySearch(opts: {
  readonly query: string;
  readonly relayId: string;
  readonly preferredEngine?: SearchEngineName;
  readonly engines?: readonly SearchEngineName[];
  readonly maxResults?: number;
  readonly region?: string;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}): Promise<RelaySearchResponse> {
  const baseOrder = opts.engines?.length ? [...opts.engines] : [...DEFAULT_ENGINES];
  const order: SearchEngineName[] = opts.preferredEngine
    ? [opts.preferredEngine, ...baseOrder.filter((e) => e !== opts.preferredEngine)]
    : baseOrder;

  const attempts: SearchAttemptOutcome[] = [];
  for (const engine of order) {
    const outcome = await runEngineQuery({
      query: opts.query,
      engine,
      relayId: opts.relayId,
      maxResults: opts.maxResults,
      region: opts.region,
      timeoutMs: opts.timeoutMs,
      fetchImpl: opts.fetchImpl,
    });
    attempts.push(outcome);

    if (outcome.kind === "ok") {
      const seen = new Set<string>();
      const deduped = outcome.results.filter((hit) => {
        if (seen.has(hit.url)) return false;
        seen.add(hit.url);
        return true;
      });
      return {
        ok: true,
        results: deduped.slice(0, opts.maxResults ?? 10),
        engineUsed: engine,
        verifiedEmpty: outcome.verifiedEmpty,
        relayId: opts.relayId,
        attempts,
      };
    }
  }

  return {
    ok: false,
    results: [],
    verifiedEmpty: false,
    relayId: opts.relayId,
    attempts,
  };
}
