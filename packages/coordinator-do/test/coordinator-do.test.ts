import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { DurableObjectState, SqlStorage } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SearchCoordinatorDO,
  createDoHostPacer,
  createDoRateLimiter,
  createDoSearchCoordinator,
  type CoordinatorNamespaceLike,
} from "../src/coordinator-do.js";

function createSqliteDurableObjectState(): DurableObjectState {
  const db = new DatabaseSync(":memory:");
  const sql: SqlStorage = {
    exec<T extends Record<string, unknown>>(query: string, ...bindings: unknown[]) {
      const trimmed = query.trim();
      if (bindings.length === 0 && trimmed.includes(";") && /^CREATE\b/i.test(trimmed)) {
        db.exec(trimmed);
        return { toArray: () => [] as T[] };
      }
      const stmt = db.prepare(trimmed);
      const args = bindings as SQLInputValue[];
      if (/^SELECT\b/i.test(trimmed)) {
        const rows = stmt.all(...args) as T[];
        return { toArray: () => rows };
      }
      stmt.run(...args);
      return { toArray: () => [] as T[] };
    },
  };
  return {
    storage: { sql },
    async blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T> {
      return await callback();
    },
  };
}

function createShardedNamespace(): {
  readonly ns: CoordinatorNamespaceLike;
  readonly shardNames: () => string[];
} {
  const shards = new Map<string, SearchCoordinatorDO>();
  return {
    ns: {
      getByName(name: string) {
        let shard = shards.get(name);
        if (!shard) {
          shard = new SearchCoordinatorDO(createSqliteDurableObjectState(), {});
          shards.set(name, shard);
        }
        return shard;
      },
    },
    shardNames: () => [...shards.keys()],
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("SearchCoordinatorDO (SQLite-backed zero-sleep pacer, circuit breaker, and rate limiter)", () => {
  it("reserves atomic pacing slots returning waitMs without sleeping inside the DO", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-07T12:00:00.000Z"));

    const shard = new SearchCoordinatorDO(createSqliteDurableObjectState(), {});

    // First caller gets immediate slot (0ms); concurrent callers receive staggered waitMs
    expect(shard.reserveSlot(500)).toBe(0);
    expect(shard.reserveSlot(500)).toBe(500);
    expect(shard.reserveSlot(500)).toBe(1000);

    // Advancing wall-clock past scheduled window resets wait to 0
    vi.advanceTimersByTime(2_000);
    expect(shard.reserveSlot(500)).toBe(0);

    // Intervals above 10s clamp cleanly at 10_000ms
    expect(shard.reserveSlot(25_000)).toBe(500);
    expect(shard.reserveSlot(500)).toBe(10_500);
  });

  it("transitions circuit-breaker state across soft failures, severe failures, backoff cap, and recovery", () => {
    vi.useFakeTimers();
    const baseMs = Date.parse("2026-12-07T12:00:00.000Z");
    vi.setSystemTime(baseMs);

    const shard = new SearchCoordinatorDO(createSqliteDurableObjectState(), {});
    expect(shard.getCooldown()).toBe(0);

    // Single non-severe failure increments count without tripping cooldown
    const firstSoft = shard.recordOutcome(false, false, 60_000);
    expect(firstSoft).toEqual({ consecutiveFailures: 1, degradedUntilMs: 0 });
    expect(shard.getCooldown()).toBe(0);

    // Second consecutive failure opens circuit with 2 * cooldownMs backoff
    const secondSoft = shard.recordOutcome(false, false, 60_000);
    expect(secondSoft.consecutiveFailures).toBe(2);
    expect(secondSoft.degradedUntilMs).toBe(baseMs + 120_000);
    expect(shard.getCooldown()).toBe(baseMs + 120_000);

    // Repeated failures cap backoff at 300_000ms
    for (let i = 0; i < 6; i += 1) {
      shard.recordOutcome(false, false, 60_000);
    }
    const capped = shard.recordOutcome(false, false, 60_000);
    expect(capped.degradedUntilMs).toBe(baseMs + 300_000);

    // Success resets consecutiveFailures and cooldown to 0
    const recovered = shard.recordOutcome(true);
    expect(recovered).toEqual({ consecutiveFailures: 0, degradedUntilMs: 0 });
    expect(shard.getCooldown()).toBe(0);

    // Single severe failure (e.g. CAPTCHA or 429) trips circuit immediately
    const severe = shard.recordOutcome(false, true, 45_000);
    expect(severe).toEqual({ consecutiveFailures: 1, degradedUntilMs: baseMs + 45_000 });
  });

  it("enforces sliding-window rate limits and routes coordination atoms to isolated shards", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-07T12:00:00.000Z"));

    const { ns, shardNames } = createShardedNamespace();
    const searchCoord = createDoSearchCoordinator(ns);
    const hostPacer = createDoHostPacer(ns);
    const rateLimiter = createDoRateLimiter(ns);

    // Engine/relay circuit state and pacing shards stay isolated per key
    await searchCoord.recordOutcome("relay:https://iad.example/api/search", false, true, 30_000);
    const cooldowns = await searchCoord.getCooldowns([
      "relay:https://iad.example/api/search",
      "relay:https://fra.example/api/search",
    ]);
    expect(cooldowns["relay:https://iad.example/api/search"]).toBeGreaterThan(Date.now());
    expect(cooldowns["relay:https://fra.example/api/search"]).toBe(0);

    expect(await searchCoord.reservePacingSlot("bing", 400)).toBe(0);
    expect(await searchCoord.reservePacingSlot("bing", 400)).toBe(400);
    expect(await searchCoord.reservePacingSlot("yahoo", 400)).toBe(0);

    expect(await hostPacer.reserveHostSlot("Apex.Example", 200)).toBe(0);
    expect(await hostPacer.reserveHostSlot("apex.example", 200)).toBe(200);

    // Sliding-window rate limit admits up to limitPerWindow, blocks overflow, then recovers
    const r1 = await rateLimiter.checkRateLimit("tenant-alpha", 2, 10_000);
    const r2 = await rateLimiter.checkRateLimit("tenant-alpha", 2, 10_000);
    const r3 = await rateLimiter.checkRateLimit("tenant-alpha", 2, 10_000);
    expect(r1).toEqual({ allowed: true, remaining: 1, retryAfterSec: 0 });
    expect(r2).toEqual({ allowed: true, remaining: 0, retryAfterSec: 0 });
    expect(r3.allowed).toBe(false);
    expect(r3.retryAfterSec).toBeGreaterThanOrEqual(1);

    // Tenant beta has an independent shard
    const beta = await rateLimiter.checkRateLimit("tenant-beta", 2, 10_000);
    expect(beta.allowed).toBe(true);

    // Sliding past window frees tenant alpha
    vi.advanceTimersByTime(10_500);
    const recovered = await rateLimiter.checkRateLimit("tenant-alpha", 2, 10_000);
    expect(recovered.allowed).toBe(true);

    expect(shardNames().sort()).toEqual([
      "engine:bing",
      "engine:yahoo",
      "host:apex.example",
      "ratelimit:tenant-alpha",
      "ratelimit:tenant-beta",
      "relay:https://fra.example/api/search",
      "relay:https://iad.example/api/search",
    ]);
  });
});
