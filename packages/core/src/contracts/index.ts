import { z } from "zod";

export const DomainSchema = z
  .string()
  .trim()
  .min(3)
  .transform((raw) => normalizeDomain(raw))
  .refine((d) => d.includes(".") && !d.includes(" "), {
    message: "Invalid domain name",
  });

export type NormalizedDomain = string & { readonly __brand: "NormalizedDomain" };

export const VALID_DOMAIN_RE =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/;

export function normalizeDomain(input: string): string {
  let s = input.trim().toLowerCase();
  if (!s) return "";
  if (!s.startsWith("http://") && !s.startsWith("https://")) {
    s = `https://${s}`;
  }
  try {
    const parsed = new URL(s);
    return parsed.hostname.replace(/^www\./, "").replace(/\.+$/, "");
  } catch {
    return (
      input
        .trim()
        .toLowerCase()
        .replace(/^https?:\/\//, "")
        .replace(/^www\./, "")
        .split(/[/?#]/)[0]
        ?.replace(/:\d+$/, "")
        .replace(/\.+$/, "") ?? ""
    );
  }
}

export function asNormalizedDomain(input: string): NormalizedDomain | null {
  const d = normalizeDomain(input);
  if (!d || !d.includes(".") || d.includes(" ") || d.length > 253) {
    return null;
  }
  return d as NormalizedDomain;
}

export function normalizeUrl(input: string): string {
  try {
    const u = new URL(input.trim());
    u.hash = "";
    const dropParams = [
      "utm_source",
      "utm_medium",
      "utm_campaign",
      "utm_term",
      "utm_content",
      "gclid",
      "fbclid",
      "msclkid",
    ];
    for (const key of dropParams) {
      u.searchParams.delete(key);
    }
    const cleanPath = u.pathname.replace(/\/+$/, "") || "/";
    u.pathname = cleanPath;
    return u.toString();
  } catch {
    return input.trim();
  }
}

export const SearchEngineNameSchema = z.enum([
  "ddg_html",
  "ddg",
  "bing",
  "bing_news",
  "google_news",
  "yahoo",
  "aol",
]);
export type SearchEngineName = z.infer<typeof SearchEngineNameSchema>;

export const SearchHitSchema = z.object({
  title: z.string(),
  url: z.string().url(),
  snippet: z.string().default(""),
});
export type SearchHit = z.infer<typeof SearchHitSchema>;

/**
 * Fail-closed search transport outcome contract.
 * Provider refusals and HTTP 200 challenge pages cannot turn into silent empty results.
 */
export const SearchAttemptOutcomeSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("ok"),
    engine: SearchEngineNameSchema,
    relayId: z.string(),
    results: z.array(SearchHitSchema),
    verifiedEmpty: z.boolean(),
    latencyMs: z.number().nonnegative(),
  }),
  z.object({
    kind: z.literal("http_error"),
    engine: SearchEngineNameSchema,
    relayId: z.string(),
    statusCode: z.number().int(),
    latencyMs: z.number().nonnegative(),
  }),
  z.object({
    kind: z.literal("challenge"),
    engine: SearchEngineNameSchema,
    relayId: z.string(),
    signals: z.array(z.string()).min(1),
    latencyMs: z.number().nonnegative(),
  }),
  z.object({
    kind: z.literal("unverified_empty"),
    engine: SearchEngineNameSchema,
    relayId: z.string(),
    reason: z.string(),
    latencyMs: z.number().nonnegative(),
  }),
  z.object({
    kind: z.literal("network_error"),
    engine: SearchEngineNameSchema,
    relayId: z.string(),
    message: z.string(),
    latencyMs: z.number().nonnegative(),
  }),
]);
export type SearchAttemptOutcome = z.infer<typeof SearchAttemptOutcomeSchema>;

export const EvidencePageSchema = z.object({
  url: z.string().url(),
  normalizedUrl: z.string().url(),
  title: z.string().default(""),
  markdown: z.string(),
  contentHash: z.string().min(8),
  fetchedAt: z.string().datetime(),
  fetchMethod: z.enum(["http", "browser_render", "search_snippet", "registry", "replay_cassette"]),
  statusCode: z.number().int().default(200),
  sourceKind: z.enum(["official", "third_party", "registry"]),
  discoveredLinks: z.array(z.string()).default([]),
});
export type EvidencePage = z.infer<typeof EvidencePageSchema>;

export const FieldKindSchema = z.enum([
  "text",
  "number",
  "boolean",
  "enum",
  "multi_enum",
]);
export type FieldKind = z.infer<typeof FieldKindSchema>;

export const FieldSpecSchema = z.object({
  key: z
    .string()
    .trim()
    .min(1)
    .regex(/^[a-z][a-z0-9_]*$/, "Field key must be snake_case"),
  label: z.string().trim().min(1),
  description: z.string().trim().min(1),
  kind: FieldKindSchema,
  options: z.array(z.string().trim().min(1)).optional(),
  required: z.boolean().default(false),
  isYearInteger: z.boolean().default(false),
});
export type FieldSpec = z.infer<typeof FieldSpecSchema>;

export const ScalarValueSchema = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.array(z.string()),
]);
export type ScalarValue = z.infer<typeof ScalarValueSchema>;

export const ReceiptMethodSchema = z.enum([
  "official_quote",
  "search_quote",
  "registry",
  "supplied",
  "derived",
]);
export type ReceiptMethod = z.infer<typeof ReceiptMethodSchema>;

/**
 * Discriminated union enforcing the QuoteBank proof invariant:
 * a "verified" receipt cannot exist without a verbatim quote, source URL, and content hash.
 */
export const FieldReceiptSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("verified"),
    fieldKey: z.string().trim().min(1),
    value: ScalarValueSchema,
    quote: z.string().trim().min(3, "A verified field requires a verbatim quote").max(2500),
    sourceUrl: z.string().max(2048).url("A verified field requires a real source URL"),
    sourceTitle: z.string().optional(),
    contentHash: z.string().trim().min(8),
    fetchedAt: z.string().datetime(),
    method: ReceiptMethodSchema,
    derivedFromKeys: z.array(z.string()).optional(),
  }),
  z.object({
    status: z.literal("not_found"),
    fieldKey: z.string().trim().min(1),
    reason: z.string().trim().min(1),
    checkedUrls: z.array(z.string()).default([]),
  }),
  z.object({
    status: z.literal("blocked"),
    fieldKey: z.string().trim().min(1),
    reason: z.string().trim().min(1),
    sourceUrl: z.string().optional(),
    statusCode: z.number().int().optional(),
  }),
]);
export type FieldReceipt = z.infer<typeof FieldReceiptSchema>;

/**
 * Cloudflare Workers (`workerd`) throws `TypeError: Illegal invocation` if a stored
 * `globalThis.fetch` reference is called with a class instance as `this` (`this.fetchImpl(...)`).
 * Always wrap `fetch` through `resolveFetch` so `globalThis` remains the receiver.
 */
export const defaultFetch: typeof fetch = (input, init) => globalThis.fetch(input, init);

export function resolveFetch(fetchImpl?: typeof fetch): typeof fetch {
  if (!fetchImpl || fetchImpl === globalThis.fetch) {
    return defaultFetch;
  }
  return (input, init) => fetchImpl(input, init);
}
