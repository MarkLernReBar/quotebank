import { describe, expect, it } from "vitest";
import {
  FieldReceiptSchema,
  SearchAttemptOutcomeSchema,
  SearchEngineNameSchema,
  asNormalizedDomain,
  normalizeDomain,
  normalizeUrl,
} from "../src/contracts/index.js";

describe("QuoteBank domain contracts and structural invariants", () => {
  it("normalizes domains, enforces branded NormalizedDomain, and strips tracking parameters", () => {
    expect(normalizeDomain("https://www.ApexHVAC.example/about?ref=1")).toBe("apexhvac.example");
    expect(normalizeDomain("  WWW.Example.ORG. ")).toBe("example.org");
    expect(asNormalizedDomain("https://www.ApexHVAC.example/team")).toBe("apexhvac.example");
    expect(asNormalizedDomain("not a domain")).toBeNull();
    expect(asNormalizedDomain("localhost")).toBeNull();
    expect(
      normalizeUrl("https://apexhvac.example/services/?utm_source=search&fbclid=abc&id=42#top"),
    ).toBe("https://apexhvac.example/services?id=42");
  });

  it("rejects verified receipts that lack a verbatim quote or valid source URL", () => {
    const missingQuote = FieldReceiptSchema.safeParse({
      status: "verified",
      fieldKey: "truck_count",
      value: 14,
      quote: "",
      sourceUrl: "https://apexhvac.example/about",
      contentHash: "sha256_12345678",
      fetchedAt: "2026-12-03T12:00:00.000Z",
      method: "official_quote",
    });
    expect(missingQuote.success).toBe(false);

    const invalidUrl = FieldReceiptSchema.safeParse({
      status: "verified",
      fieldKey: "truck_count",
      value: 14,
      quote: "We operate 14 commercial service trucks across Ohio.",
      sourceUrl: "not-a-url",
      contentHash: "sha256_12345678",
      fetchedAt: "2026-12-03T12:00:00.000Z",
      method: "official_quote",
    });
    expect(invalidUrl.success).toBe(false);

    const valid = FieldReceiptSchema.safeParse({
      status: "verified",
      fieldKey: "truck_count",
      value: 14,
      quote: "We operate 14 commercial service trucks across Ohio.",
      sourceUrl: "https://apexhvac.example/about",
      contentHash: "sha256_12345678",
      fetchedAt: "2026-12-03T12:00:00.000Z",
      method: "official_quote",
    });
    expect(valid.success).toBe(true);
  });

  it("rejects unknown third-party search engine names and requires challenge signals", () => {
    expect(SearchEngineNameSchema.safeParse("bing").success).toBe(true);
    expect(SearchEngineNameSchema.safeParse("ddg_html").success).toBe(true);
    expect(SearchEngineNameSchema.safeParse("paid_serp_api").success).toBe(false);

    const emptySignals = SearchAttemptOutcomeSchema.safeParse({
      kind: "challenge",
      engine: "bing",
      relayId: "test",
      signals: [],
      latencyMs: 12,
    });
    expect(emptySignals.success).toBe(false);
  });
});
