import {
  normalizeUrl,
  type EvidencePage,
  type FieldReceipt,
  type SearchEngineName,
} from "../contracts/index.js";
import {
  HttpPageFetcher,
  R2PageBank,
  type BrowserRenderPort,
  type R2BucketLike,
} from "../acquire/index.js";
import { SearchRouter } from "../search/index.js";
import {
  buildVerifiedReceipt,
  verifyNumericValueInQuote,
  verifyQuoteAgainstPage,
} from "../verify/index.js";
import { FROZEN_CASSETTES_V1, type FrozenCassette } from "./cassettes.js";

export interface ReplayInvariantReport {
  readonly caseId: string;
  readonly passed: boolean;
  readonly fabricatedValues: number;
  readonly duplicateUrls: number;
  readonly duplicateQueries: number;
  readonly blockedFetches: number;
  readonly verifiedFields: number;
  readonly rejectedAdversarial: number;
  readonly r2ObjectCount: number;
  readonly durationMs: number;
  readonly failures: string[];
  readonly receipts: FieldReceipt[];
}

function createMemoryR2Bucket(): R2BucketLike & { keys(): string[] } {
  const objects = new Map<string, string>();
  return {
    async get(key: string) {
      const value = objects.get(key);
      if (value === undefined) return null;
      return { text: async () => value };
    },
    async put(key: string, value: string) {
      objects.set(key, value);
    },
    async head(key: string) {
      return objects.has(key) ? { key } : null;
    },
    keys() {
      return [...objects.keys()];
    },
  };
}

function detectEngineFromUrl(url: string): SearchEngineName | null {
  if (url.includes("html.duckduckgo.com")) return "ddg_html";
  if (url.includes("lite.duckduckgo.com")) return "ddg";
  if (url.includes("bing.com/news/search")) return "bing_news";
  if (url.includes("bing.com/search")) return "bing";
  if (url.includes("news.google.com/rss/search")) return "google_news";
  if (url.includes("search.yahoo.com")) return "yahoo";
  if (url.includes("search.aol.com")) return "aol";
  return null;
}

function extractQueryParam(url: string): string {
  try {
    const parsed = new URL(url);
    return (parsed.searchParams.get("q") ?? parsed.searchParams.get("p") ?? "").trim().toLowerCase();
  } catch {
    return "";
  }
}

export async function runFrozenCassette(
  cassette: FrozenCassette,
): Promise<ReplayInvariantReport> {
  const started = Date.now();
  const failures: string[] = [];

  const rawQueryHits = new Map<string, number>();
  const rawUrlHits = new Map<string, number>();

  const searchFetch: typeof fetch = async (input) => {
    const url = String(input);
    const engine = detectEngineFromUrl(url);
    const query = extractQueryParam(url);
    if (!engine) {
      return new Response("unknown search host", { status: 404 });
    }
    const hitKey = `${engine}|${query}`;
    rawQueryHits.set(hitKey, (rawQueryHits.get(hitKey) ?? 0) + 1);

    const matched = cassette.serpResponses.find(
      (r) => r.engine === engine && query.includes(r.queryIncludes.toLowerCase()),
    );
    if (!matched) {
      return new Response("no cassette response", { status: 503 });
    }
    return new Response(matched.body, {
      status: matched.status,
      headers: { "content-type": "text/html; charset=utf-8" },
    });
  };

  const router = new SearchRouter({
    relayUrls: [],
    allowDirectFallback: true,
    minDirectIntervalMs: 0,
    fetchImpl: searchFetch,
  });

  for (let i = 0; i < cassette.queries.length; i += 1) {
    const q = cassette.queries[i]!;
    const res = await router.search(q, { preferredEngine: cassette.preferredEngine });
    if (!res.ok) {
      failures.push(`search failed for query "${q}"`);
    }
    if (i > 0 && !res.fromCache) {
      failures.push(`expected duplicate query "${q}" to serve from cache`);
    }
  }

  const bucket = createMemoryR2Bucket();
  const pageBank = new R2PageBank(bucket);

  const pageFetch: typeof fetch = async (input) => {
    const rawUrl = String(input);
    const norm = normalizeUrl(rawUrl);
    rawUrlHits.set(norm, (rawUrlHits.get(norm) ?? 0) + 1);

    const entry = cassette.htmlByUrl[rawUrl] ?? cassette.htmlByUrl[norm];
    if (!entry) {
      return new Response("not found", { status: 404 });
    }
    return new Response(entry.body || null, {
      status: entry.status,
      headers: entry.headers,
    });
  };

  const browserRender: BrowserRenderPort | undefined = cassette.renderedHtmlByUrl
    ? {
        async renderHtml(url: string) {
          const html =
            cassette.renderedHtmlByUrl?.[url] ??
            cassette.renderedHtmlByUrl?.[normalizeUrl(url)];
          return html ? { html, statusCode: 200 } : null;
        },
      }
    : undefined;

  const fetcher = new HttpPageFetcher({
    pageBank,
    browserRender,
    minHostDelayMs: 0,
    fetchImpl: pageFetch,
  });

  let blockedFetches = 0;
  for (const item of cassette.fetchPlan) {
    const outcome = await fetcher.fetchPage(item.url, {
      targetDomain: cassette.targetDomain,
      allowBrowserFallback: item.allowBrowserFallback,
    });
    if (item.expectBlocked) {
      if (outcome.kind !== "blocked") {
        failures.push(`expected blocked fetch for ${item.url}, got ${outcome.kind}`);
      } else {
        blockedFetches += 1;
      }
    } else if (outcome.kind !== "ok") {
      failures.push(`expected ok fetch for ${item.url}, got ${outcome.kind}`);
    }
  }

  const receipts: FieldReceipt[] = [];
  let verifiedFields = 0;
  let rejectedAdversarial = 0;
  let fabricatedValues = 0;

  for (const candidate of cassette.candidates) {
    const page: EvidencePage | null = await pageBank.get(candidate.sourceUrl);
    if (!page) {
      failures.push(`missing banked page for candidate ${candidate.spec.key}: ${candidate.sourceUrl}`);
      continue;
    }

    const receipt = buildVerifiedReceipt({
      spec: candidate.spec,
      rawValue: candidate.rawValue,
      quote: candidate.quote,
      page,
      entityName: cassette.entityName,
      targetDomain: cassette.targetDomain,
      checkedUrls: [page.url],
    });
    receipts.push(receipt);

    if (receipt.status !== candidate.expectStatus) {
      failures.push(
        `candidate ${candidate.spec.key}: expected ${candidate.expectStatus}, got ${receipt.status}`,
      );
    }

    if (receipt.status === "verified") {
      verifiedFields += 1;
      const quoteValid = verifyQuoteAgainstPage(receipt.quote, page);
      const numericValid =
        candidate.spec.kind !== "number" ||
        typeof receipt.value !== "number" ||
        verifyNumericValueInQuote(receipt.value, receipt.quote);
      if (!quoteValid || !numericValid) {
        fabricatedValues += 1;
      }
    } else if (receipt.status === "not_found" && candidate.expectStatus === "not_found") {
      rejectedAdversarial += 1;
      if (candidate.expectedReason && receipt.reason !== candidate.expectedReason) {
        failures.push(
          `candidate ${candidate.spec.key}: expected reason ${candidate.expectedReason}, got ${receipt.reason}`,
        );
      }
    }
  }

  const duplicateUrls = [...rawUrlHits.values()].filter((n) => n > 1).length;
  const duplicateQueries = [...rawQueryHits.values()].filter((n) => n > 1).length;
  const r2Keys = bucket.keys();

  if (fabricatedValues > 0) failures.push(`fabricatedValues=${fabricatedValues} (must be 0)`);
  if (duplicateUrls > 0) failures.push(`duplicateUrls=${duplicateUrls} (must be 0)`);
  if (duplicateQueries > 0) failures.push(`duplicateQueries=${duplicateQueries} (must be 0)`);
  if (blockedFetches !== cassette.expected.expectedBlockedFetches) {
    failures.push(`blockedFetches=${blockedFetches} != ${cassette.expected.expectedBlockedFetches}`);
  }
  if (verifiedFields < cassette.expected.minVerifiedFields) {
    failures.push(`verifiedFields=${verifiedFields} < ${cassette.expected.minVerifiedFields}`);
  }
  if (rejectedAdversarial !== cassette.expected.expectedRejected) {
    failures.push(`rejectedAdversarial=${rejectedAdversarial} != ${cassette.expected.expectedRejected}`);
  }
  if (!r2Keys.every((k) => /^pages\/[a-f0-9]{64}\.json$/.test(k))) {
    failures.push(`non-content-addressed R2 key detected: ${r2Keys.join(", ")}`);
  }

  return {
    caseId: cassette.id,
    passed: failures.length === 0,
    fabricatedValues,
    duplicateUrls,
    duplicateQueries,
    blockedFetches,
    verifiedFields,
    rejectedAdversarial,
    r2ObjectCount: r2Keys.length,
    durationMs: Date.now() - started,
    failures,
    receipts,
  };
}

export async function runAllFrozenReplays(): Promise<{
  readonly passed: boolean;
  readonly reports: ReplayInvariantReport[];
  readonly totalDurationMs: number;
}> {
  const started = Date.now();
  const reports: ReplayInvariantReport[] = [];
  for (const cassette of FROZEN_CASSETTES_V1) {
    reports.push(await runFrozenCassette(cassette));
  }
  return {
    passed: reports.every((r) => r.passed),
    reports,
    totalDurationMs: Date.now() - started,
  };
}
