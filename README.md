# quotebank

**Zero-AWS, zero-paid-search-API web research core for AI agents, with multi-ASN HMAC search relays, Cloudflare R2 content-addressed Page Bank, zero-sleep Durable Object pacing, and 0ms verbatim quote verification.**

Built as a strict TypeScript monorepo targeting Node 22+, Cloudflare Workers, Vercel regional functions, Deno Deploy, and Fly.io, with only `zod` and `node-html-parser` in `@quotebank/core`.

[![CI](https://github.com/MarkLernReBar/quotebank/actions/workflows/ci.yml/badge.svg)](https://github.com/MarkLernReBar/quotebank/actions/workflows/ci.yml)
[![Runtime](https://img.shields.io/badge/runtime-TypeScript%20%7C%20Node%2022%2B-3178C6)](package.json)
[![Tests](https://img.shields.io/badge/vitest-29%20passing-2ea44f)](packages/core/test)
[![Edge](https://img.shields.io/badge/edge-Cloudflare%20Workers%20%2B%20Vercel%20Edge%20%2B%20R2-f38020)](apps/search-relay)
[![MIT License](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

## Why standard approaches break

| Production failure | Paid SERP APIs and ungrounded RAG scrapers | What quotebank guarantees mechanically |
| --- | --- | --- |
| HTTP 200 CAPTCHA walls and decoy SERPs | Treat a 200 response with zero parsed links as a clean empty result, or ingest dictionary decoy pages when Bing ignores operators. | `runEngineQuery` fails closed with typed `challenge` and `unverified_empty` outcomes, detects first-word and `site:` decoys, and fails over across 7 owned parsers. |
| SSRF redirects and unbounded payload OOMs | Validate only the initial URL and call `res.text()`, allowing a 302 redirect to `169.254.169.254` or a 50 MB body to crash the Worker isolate. | `HttpPageFetcher` re-validates every hop across a manual 4-hop redirect loop via `isSafePublicHttpUrl` and caps streaming reads at 600 KB in `readBoundedText`. |
| Duplicate fetches and per-query SERP billing | Pay per search call and re-scrape tracking-parameterized variants of the same page across concurrent agent tasks. | `SearchRouter` coalesces in-flight queries with a 500-entry TTL cache, and `R2PageBank` stores each normalized URL once at `pages/<sha256(normalizedUrl)>.json`. |
| Idle Durable Object sleep billing and isolate storms | Either sleep inside a single global Durable Object (burning wall-clock GB-seconds) or drop pacing state across isolates. | `SearchCoordinatorDO` shards SQLite state by `engine:<name>`, `relay:<url>`, `host:<domain>`, and `ratelimit:<tenant>`, returning `waitMs` so callers sleep outside the DO. |
| Hallucinated numbers and mismatched citations | Accept an LLM JSON payload as long as its schema parses, letting invented metrics hide behind real sentences or wrong-entity pages. | `buildVerifiedReceipt` runs 0ms deterministic `verifyQuoteAgainstPage`, `verifyNumericValueInQuote`, and `verifyEntityMatchOnPage`, rejecting ungrounded claims as `not_found`. |

## Verify in 30 seconds

Run the full typecheck, unit test suite, structural invariant checks, and deterministic offline cassette replay with zero API keys and zero external network calls:

```sh
pnpm install
pnpm typecheck
pnpm test
pnpm check:invariants
pnpm check:invariants:selftest
pnpm replay
```

Captured output from this repository:

```text
packages/core test$ vitest run
  ✓ test/contracts.test.ts (3 tests)
  ✓ test/quote-verifier.test.ts (4 tests)
  ✓ test/ssrf-hardening.test.ts (5 tests)
  ✓ test/relay-auth-hardening.test.ts (4 tests)
  ✓ test/replay.test.ts (1 test)
  ✓ test/search-acquire.test.ts (6 tests)
  Test Files  6 passed (6) | Tests  23 passed (23)

apps/search-relay test$ vitest run
  ✓ test/relay.test.ts (3 tests)
  Test Files  1 passed (1) | Tests  3 passed (3)

packages/coordinator-do test$ vitest run
  ✓ test/coordinator-do.test.ts (3 tests)
  Test Files  1 passed (1) | Tests  3 passed (3)

node scripts/check-invariants.mjs --self-test
  [PASS catches broken sample] no-unbound-worker-fetch -> packages/core/src/acquire/example.ts: raw unbound fetch default (fetchImpl ?? fetch). Fix: use resolveFetch(opts.fetchImpl) from @quotebank/core/contracts (prevents Cloudflare Workers Illegal invocation).
Self-test passed: all 1/1 invariant rules catch their broken samples.

pnpm --filter @quotebank/core replay
PASS regional_hvac_cassette (29ms) fv=0 dup_u=0 dup_q=0 blocked_ssrf=0 verified=3 rejected=2 r2_pages=2
PASS clinical_group_cassette (1ms) fv=0 dup_u=0 dup_q=0 blocked_ssrf=1 verified=2 rejected=1 r2_pages=1
PASS cold_chain_cassette (3ms) fv=0 dup_u=0 dup_q=0 blocked_ssrf=0 verified=2 rejected=1 r2_pages=1

Frozen cassette replay suite: ALL PASS in 33ms
```

## Architecture

Every query and page fetch crosses explicit fail-closed boundaries before any extracted claim can become a verified receipt.

```mermaid
flowchart LR
    Q["Agent Query"] --> SR["SearchRouter\n(in-flight dedupe + 500-entry TTL cache)"]
    SR --> RELAY["6-Region HMAC Search Relays\n(iad, sfo, cle, fra, lhr, sin + CF/Deno/Fly)"]
    SR --> DO["Sharded SQLite DO Pacer\n(engine, relay, host, ratelimit)"]
    RELAY --> PARSE["7-Engine SERP Parsers\n(fail-closed challenge + decoy guard)"]
    PARSE --> FETCH["SSRF-Pinned HttpPageFetcher\n(4-hop manual redirect + 600 KB cap)"]
    DO --> FETCH
    FETCH --> BANK["R2 Page Bank\n(pages/sha256.json)"]
    BANK --> VERIFY["0ms Quote Verifier\n(verbatim bytes + numeric + entity check)"]
    VERIFY --> REPLAY["Offline Cassette Replay\n(under 1s, fv=0, dup_u=0, dup_q=0)"]
```

## Minimal usage

```ts
import {
	HttpPageFetcher,
	MemoryPageBank,
	SearchRouter,
	buildVerifiedReceipt,
} from "@quotebank/core";

const router = new SearchRouter({
	relayUrls: [
		"https://relay.example/api/search-iad",
		"https://relay.example/api/search-fra",
	],
	relaySecret: process.env.QUOTEBANK_SEARCH_RELAY_SECRET,
});

const search = await router.search("Apex Mechanical commercial HVAC Ohio");
const bank = new MemoryPageBank();
const fetcher = new HttpPageFetcher({ pageBank: bank });
const fetched = await fetcher.fetchPage(search.results[0]!.url, {
	targetDomain: "apexmechanical.example",
});

if (fetched.kind === "ok") {
	const receipt = buildVerifiedReceipt({
		spec: {
			key: "location_count",
			label: "Locations",
			description: "Regional branch count",
			kind: "number",
			required: true,
			isYearInteger: false,
		},
		rawValue: 4,
		quote: "Founded in 2004, we operate 4 regional locations and 26 commercial service trucks.",
		page: fetched.page,
		entityName: "Apex Mechanical",
		targetDomain: "apexmechanical.example",
		checkedUrls: [fetched.page.url],
	});
	// receipt.status is "verified" only if the quote and the number 4 appear in page bytes.
	console.log(receipt.status);
}
```

## Package guide

| Path | Package | Responsibility |
| --- | --- | --- |
| [`packages/core`](packages/core) | `@quotebank/core` | Domain-neutral Zod contracts, `resolveFetch`, Web Crypto HMAC-SHA256 relay auth, 7-engine SERP parsers, `SearchRouter`, `MemoryPageBank`, `R2PageBank`, SSRF-hardened `HttpPageFetcher`, bounded 260 KB sitemap discovery, 0ms quote and numeric verifier, and deterministic cassette replay. |
| [`apps/search-relay`](apps/search-relay) | `@quotebank/search-relay` | Multi-ASN Web-Standards `POST` search relay for 6 pinned Vercel regions (`iad1`, `sfo1`, `cle1`, `fra1`, `lhr1`, `sin1`), Cloudflare Workers, Deno Deploy, Fly.io, and Node. Enforces an 8 KB body cap, 60-second HMAC replay window, dual-secret rotation, and zero wildcard CORS. |
| [`packages/coordinator-do`](packages/coordinator-do) | `@quotebank/coordinator-do` | Sharded SQLite Cloudflare Durable Object (`SearchCoordinatorDO`) and adapter factories (`createDoSearchCoordinator`, `createDoHostPacer`, `createDoRateLimiter`) for cross-isolate circuit breakers, zero-sleep pacing, and sliding-window rate limiting. |
| [`scripts/check-invariants.mjs`](scripts/check-invariants.mjs) | Structural check | Blocks raw unbound `fetchImpl ?? fetch` defaults across all source trees before deployment to Cloudflare Workers, with `--self-test` proving the check catches broken code. |

## Deployment targets

Configure relay secrets using `QUOTEBANK_SEARCH_RELAY_SECRET` and optional `QUOTEBANK_SEARCH_RELAY_SECRET_NEXT` for zero-downtime key rotation:

- **Vercel 6-region relays.** Deploy [`apps/search-relay`](apps/search-relay) with [`vercel.json`](apps/search-relay/vercel.json) to expose `/api/search-iad`, `/api/search-sfo`, `/api/search-cle`, `/api/search-fra`, `/api/search-lhr`, and `/api/search-sin`.
- **Cloudflare Workers relay.** Deploy [`apps/search-relay/src/cf-worker.ts`](apps/search-relay/src/cf-worker.ts) using [`wrangler.jsonc`](apps/search-relay/wrangler.jsonc).
- **Deno Deploy relay.** Run [`apps/search-relay/src/deno-server.ts`](apps/search-relay/src/deno-server.ts) on Deno Deploy.
- **Fly.io or container relay.** Build [`apps/search-relay/Dockerfile.fly`](apps/search-relay/Dockerfile.fly) with [`fly.toml`](apps/search-relay/fly.toml), or run locally with `pnpm dev:relay`.
- **Cloudflare Durable Objects.** Export `SearchCoordinatorDO` from your Worker entry and bind `createDoSearchCoordinator`, `createDoHostPacer`, and `createDoRateLimiter` to the DO namespace.

<!-- PORTFOLIO_STACK_START -->
## Part of the Proof-Carrying Agents stack

This repository belongs to **Layer 1. Honest perception, prospect intelligence, and grounded decisions** in Mark Lerner's open-source [Proof-Carrying Agents portfolio](https://github.com/MarkLernReBar). Every repository replaces prompt guesswork with a mechanical check you can verify offline.

| Repository | Mechanical guarantee |
| --- | --- |
| [openprospect](https://github.com/MarkLernReBar/openprospect) | Open-source, provider-agnostic B2B prospect research and enrichment plugin for Claude Code, Codex, Cursor, and Antigravity (8 skills, 10 MCP tools) |
| [domain-footprint-probe](https://github.com/MarkLernReBar/domain-footprint-probe) | Zero-LLM operational software fingerprinter, static-plus-XHR inventory counter, zero-eval recipe compiler, and public registry clients |
| [localcrawl](https://github.com/MarkLernReBar/localcrawl) | Self-hosted, SSRF-hardened Firecrawl-compatible API, CLI, Python SDK, and MCP server |
| [conformal-discovery-bandit](https://github.com/MarkLernReBar/conformal-discovery-bandit) | Cold-start conformal threshold calibrator, 4-channel SPRT discovery bandit, and ground-truth-free decision-drift ledger |
| [decision-spec](https://github.com/MarkLernReBar/decision-spec) | YAML decision compiler with selection over generation and conformal calibration |
| [evidence-web](https://github.com/MarkLernReBar/evidence-web) | SSRF DNS-pinned web fetch, HTTP 200 CAPTCHA guards, and CDP render checks |
| **quotebank** (this repo) | Zero-AWS TypeScript HMAC search relays, R2 Page Bank, DO pacer, and 0ms quote verification |
| [fact-truth-spine](https://github.com/MarkLernReBar/fact-truth-spine) | Prompt-injection HTML sanitizer, exact-offset UUIDv5 fact spine, 6-stage eligibility DAG, and 9-dim supply safety |
| [mail-oracle](https://github.com/MarkLernReBar/mail-oracle) | Pure-Python RFC 1035 DNS topology, 4-tier email lattice, and zero-false-verified QA |
| [measured-osint-skills](https://github.com/MarkLernReBar/measured-osint-skills) | Holdout-measured OSINT agent skills with explicit refusal contracts |
| [mobile-intel-waterfall](https://github.com/MarkLernReBar/mobile-intel-waterfall) | 4-tier early-stop mobile discovery waterfall with cached Twilio Lookup validation |

Explore all 6 layers and the complete 50-repository architecture map on the [MarkLernReBar profile](https://github.com/MarkLernReBar).
<!-- PORTFOLIO_STACK_END -->

## License

MIT. See [`LICENSE`](LICENSE).
