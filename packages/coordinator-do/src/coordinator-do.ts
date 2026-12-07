import { DurableObject, type DurableObjectState } from "cloudflare:workers";
import type { HostPacerPort } from "@quotebank/core/acquire";
import type { SearchEngineName } from "@quotebank/core/contracts";
import type { SearchCoordinatorPort } from "@quotebank/core/search";

export interface RateLimitDecision {
  readonly allowed: boolean;
  readonly remaining: number;
  readonly retryAfterSec: number;
}

export interface RateLimiterPort {
  checkRateLimit(
    tenantKey: string,
    limitPerWindow: number,
    windowMs: number,
  ): Promise<RateLimitDecision>;
}

export interface CoordinatorOutcomeResult {
  readonly degradedUntilMs: number;
  readonly consecutiveFailures: number;
}

export interface CoordinatorStubLike {
  getCooldown(): Promise<number> | number;
  recordOutcome(
    ok: boolean,
    severe?: boolean,
    cooldownMs?: number,
  ): Promise<CoordinatorOutcomeResult> | CoordinatorOutcomeResult;
  reserveSlot(minIntervalMs: number): Promise<number> | number;
  checkRateLimit(
    limitPerWindow: number,
    windowMs: number,
  ): Promise<RateLimitDecision> | RateLimitDecision;
}

export interface CoordinatorNamespaceLike {
  getByName(name: string): CoordinatorStubLike;
}

/**
 * Sharded SQLite-backed Durable Object for cluster-wide coordination across all Worker isolates.
 * Always routed per coordination atom (`engine:<name>`, `relay:<url>`, `host:<domain>`,
 * `ratelimit:<tenant>`) via `getByName()` instead of a single global bottleneck.
 *
 * Returns `waitMs` from `reserveSlot()` without sleeping inside the DO so wall-clock GB-seconds
 * stay near zero.
 */
export class SearchCoordinatorDO<Env = Record<string, unknown>> extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS circuit_state (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          consecutive_failures INTEGER NOT NULL DEFAULT 0,
          degraded_until_ms INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS pacing_slot (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          next_allowed_ms INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS rate_hits (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          ts_ms INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_rate_hits_ts ON rate_hits(ts_ms);
      `);
    });
  }

  getCooldown(): number {
    const rows = this.ctx.storage.sql
      .exec<{ degraded_until_ms: number }>(
        "SELECT degraded_until_ms FROM circuit_state WHERE id = 1",
      )
      .toArray();
    return rows[0]?.degraded_until_ms ?? 0;
  }

  recordOutcome(
    ok: boolean,
    severe = false,
    cooldownMs = 60_000,
  ): CoordinatorOutcomeResult {
    if (ok) {
      this.ctx.storage.sql.exec(
        "INSERT INTO circuit_state (id, consecutive_failures, degraded_until_ms) VALUES (1, 0, 0) ON CONFLICT(id) DO UPDATE SET consecutive_failures = 0, degraded_until_ms = 0",
      );
      return { degradedUntilMs: 0, consecutiveFailures: 0 };
    }

    const rows = this.ctx.storage.sql
      .exec<{ consecutive_failures: number }>(
        "SELECT consecutive_failures FROM circuit_state WHERE id = 1",
      )
      .toArray();
    const failures = (rows[0]?.consecutive_failures ?? 0) + 1;
    const degradedUntilMs =
      severe || failures >= 2
        ? Date.now() + Math.min(cooldownMs * failures, 300_000)
        : 0;

    this.ctx.storage.sql.exec(
      "INSERT INTO circuit_state (id, consecutive_failures, degraded_until_ms) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET consecutive_failures = excluded.consecutive_failures, degraded_until_ms = excluded.degraded_until_ms",
      failures,
      degradedUntilMs,
    );
    return { degradedUntilMs, consecutiveFailures: failures };
  }

  /**
   * Atomically reserves the next polite request slot and returns how many ms the caller should
   * wait OUTSIDE the Durable Object. Never sleeps inside the DO.
   */
  reserveSlot(minIntervalMs: number): number {
    const now = Date.now();
    const interval = Math.max(0, Math.min(minIntervalMs, 10_000));
    const rows = this.ctx.storage.sql
      .exec<{ next_allowed_ms: number }>("SELECT next_allowed_ms FROM pacing_slot WHERE id = 1")
      .toArray();
    const scheduledAt = Math.max(now, rows[0]?.next_allowed_ms ?? 0);
    const nextAllowed = scheduledAt + interval;
    this.ctx.storage.sql.exec(
      "INSERT INTO pacing_slot (id, next_allowed_ms) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET next_allowed_ms = excluded.next_allowed_ms",
      nextAllowed,
    );
    return Math.max(0, scheduledAt - now);
  }

  checkRateLimit(limitPerWindow: number, windowMs: number): RateLimitDecision {
    const now = Date.now();
    const cutoff = now - Math.max(1_000, windowMs);
    this.ctx.storage.sql.exec("DELETE FROM rate_hits WHERE ts_ms <= ?", cutoff);
    const rows = this.ctx.storage.sql
      .exec<{ cnt: number; oldest: number | null }>(
        "SELECT COUNT(*) AS cnt, MIN(ts_ms) AS oldest FROM rate_hits",
      )
      .toArray();
    const count = rows[0]?.cnt ?? 0;
    if (count >= limitPerWindow) {
      const oldest = rows[0]?.oldest ?? now;
      const retryAfterSec = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
      return { allowed: false, remaining: 0, retryAfterSec };
    }
    this.ctx.storage.sql.exec("INSERT INTO rate_hits (ts_ms) VALUES (?)", now);
    return {
      allowed: true,
      remaining: Math.max(0, limitPerWindow - count - 1),
      retryAfterSec: 0,
    };
  }
}

export function createDoSearchCoordinator(
  ns: CoordinatorNamespaceLike,
): SearchCoordinatorPort {
  return {
    async getCooldowns(keys: readonly string[]): Promise<Record<string, number>> {
      const out: Record<string, number> = {};
      await Promise.all(
        keys.map(async (key) => {
          try {
            const stub = ns.getByName(key);
            out[key] = await stub.getCooldown();
          } catch {
            // Non-fatal
          }
        }),
      );
      return out;
    },
    async recordOutcome(
      key: string,
      ok: boolean,
      severe?: boolean,
      cooldownMs?: number,
    ): Promise<void> {
      const stub = ns.getByName(key);
      await stub.recordOutcome(ok, severe, cooldownMs);
    },
    async reservePacingSlot(engine: SearchEngineName, minIntervalMs: number): Promise<number> {
      const stub = ns.getByName(`engine:${engine}`);
      return await stub.reserveSlot(minIntervalMs);
    },
  };
}

export function createDoHostPacer(ns: CoordinatorNamespaceLike): HostPacerPort {
  return {
    async reserveHostSlot(hostname: string, minIntervalMs: number): Promise<number> {
      const stub = ns.getByName(`host:${hostname.toLowerCase()}`);
      return await stub.reserveSlot(minIntervalMs);
    },
  };
}

export function createDoRateLimiter(ns: CoordinatorNamespaceLike): RateLimiterPort {
  return {
    async checkRateLimit(
      tenantKey: string,
      limitPerWindow: number,
      windowMs: number,
    ): Promise<RateLimitDecision> {
      const stub = ns.getByName(`ratelimit:${tenantKey}`);
      return await stub.checkRateLimit(limitPerWindow, windowMs);
    },
  };
}
