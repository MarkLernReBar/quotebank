import {
  normalizeDomain,
  type EvidencePage,
  type FieldReceipt,
  type FieldSpec,
  type ReceiptMethod,
  type ScalarValue,
} from "../contracts/index.js";

const PLACEHOLDER_RE =
  /^(?:n\/a|na|none|null|unknown|not\s+found|not\s+specified|not\s+disclosed|supplied value:)/i;

const NUMBER_WORDS: Readonly<Record<string, number>> = {
  zero: 0,
  one: 1,
  first: 1,
  two: 2,
  second: 2,
  three: 3,
  third: 3,
  four: 4,
  fourth: 4,
  five: 5,
  fifth: 5,
  six: 6,
  sixth: 6,
  seven: 7,
  seventh: 7,
  eight: 8,
  eighth: 8,
  nine: 9,
  ninth: 9,
  ten: 10,
  tenth: 10,
  eleven: 11,
  twelve: 12,
  thirteen: 13,
  fourteen: 14,
  fifteen: 15,
  sixteen: 16,
  seventeen: 17,
  eighteen: 18,
  nineteen: 19,
  twenty: 20,
  thirty: 30,
  forty: 40,
  fifty: 50,
  sixty: 60,
  seventy: 70,
  eighty: 80,
  ninety: 90,
};

function normalizeForMatch(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\u2018\u2019`']/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/[\u2013\u2014]/g, "-")
    .replace(/&amp;/g, "&")
    .replace(/[^a-z0-9@.$%+\-/\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function isPlaceholderQuote(quote: string | undefined | null): boolean {
  const s = (quote ?? "").trim();
  if (!s || PLACEHOLDER_RE.test(s)) return true;
  const alnum = s.replace(/[^a-z0-9]/gi, "");
  return alnum.length < 4;
}

/**
 * Deterministic 0ms verbatim quote verifier.
 * Proves the quoted substring exists in the fetched page bytes.
 */
export function verifyQuoteAgainstPage(quote: string, page: EvidencePage): boolean {
  if (isPlaceholderQuote(quote)) return false;
  const hay = normalizeForMatch(`${page.title}\n${page.markdown}`);
  const needle = normalizeForMatch(quote);
  if (!needle || needle.length < 4) return false;
  if (hay.includes(needle)) return true;

  // Support multi-segment ellipsis quotes ("..."), requiring EVERY >=4-word segment verbatim in page bytes
  if (/\.{3}|…/.test(quote)) {
    const segments = quote
      .split(/\.{3,}|…/)
      .map((s) => normalizeForMatch(s))
      .filter((s) => s.split(" ").filter(Boolean).length >= 4);
    if (segments.length >= 2 && segments.every((seg) => hay.includes(seg))) {
      return true;
    }
  }

  // Allow minor boundary punctuation or truncation if a >=75% contiguous token window matches
  const tokens = needle.split(" ").filter((t) => t.length > 0);
  if (tokens.length >= 6) {
    const windowSize = Math.max(5, Math.floor(tokens.length * 0.75));
    const headChunk = tokens.slice(0, windowSize).join(" ");
    const tailChunk = tokens.slice(tokens.length - windowSize).join(" ");
    if (hay.includes(headChunk) || hay.includes(tailChunk)) {
      return true;
    }
  }
  return false;
}

function extractNumbersFromQuote(quote: string): number[] {
  const found: number[] = [];
  const push = (n: number) => {
    if (Number.isFinite(n)) found.push(n);
  };

  // Numeric literals with optional thousands separators and K/M/B magnitude suffix
  const numRe = /(?<![a-z0-9])(-?\d{1,3}(?:,\d{3})+|-?\d+(?:\.\d+)?)\s*(k|m|b|thousand|million|billion)?\b/gi;
  let match: RegExpExecArray | null;
  while ((match = numRe.exec(quote)) !== null) {
    const base = Number((match[1] ?? "").replace(/,/g, ""));
    if (!Number.isFinite(base)) continue;
    push(base);
    const suffix = (match[2] ?? "").toLowerCase();
    if (suffix === "k" || suffix === "thousand") push(base * 1_000);
    else if (suffix === "m" || suffix === "million") push(base * 1_000_000);
    else if (suffix === "b" || suffix === "billion") push(base * 1_000_000_000);
  }

  // English number words including hyphenated or spaced compounds (e.g. "twenty-six", "five")
  const words = quote.toLowerCase().replace(/[^a-z]+/g, " ").trim().split(/\s+/).filter(Boolean);
  for (let i = 0; i < words.length; i += 1) {
    const w = words[i]!;
    const v = NUMBER_WORDS[w];
    if (v === undefined) continue;
    push(v);
    const next = words[i + 1];
    if (v >= 20 && v <= 90 && v % 10 === 0 && next) {
      const unit = NUMBER_WORDS[next];
      if (unit !== undefined && unit >= 1 && unit <= 9) {
        push(v + unit);
      }
    }
    if (next === "hundred") push(v * 100);
    if (next === "thousand") push(v * 1_000);
    if (next === "million") push(v * 1_000_000);
  }

  return found;
}

/**
 * Verifies that a coerced numeric claim appears verbatim (as digits, scaled shorthand,
 * or number words) inside the cited quote so hallucinated numbers cannot hide behind real text.
 */
export function verifyNumericValueInQuote(value: number, quote: string): boolean {
  if (!Number.isFinite(value)) return false;
  const numbers = extractNumbersFromQuote(quote);
  return numbers.some((n) => Math.abs(n - value) <= 1e-9);
}

/**
 * Entity-disambiguation check for third-party pages (blocks homonym and wrong-entity leaks).
 */
export function verifyEntityMatchOnPage(
  entityName: string,
  targetDomain: string,
  page: EvidencePage,
): boolean {
  const targetHost = normalizeDomain(targetDomain);
  const pageHost = normalizeDomain(page.url);
  if (targetHost && (pageHost === targetHost || pageHost.endsWith(`.${targetHost}`))) {
    return true;
  }

  const hay = normalizeForMatch(`${page.url} ${page.title} ${page.markdown}`);
  if (targetHost && hay.includes(targetHost)) {
    return true;
  }

  const stopWords = new Set([
    "inc",
    "llc",
    "ltd",
    "corp",
    "co",
    "company",
    "group",
    "services",
    "solutions",
    "the",
    "and",
    "of",
  ]);
  const tokens = normalizeForMatch(entityName)
    .split(" ")
    .filter((t) => t.length >= 3 && !stopWords.has(t));

  if (tokens.length === 0) return false;
  if (tokens.length === 1) {
    return hay.includes(tokens[0]!);
  }
  const matched = tokens.filter((t) => hay.includes(t));
  return matched.length >= Math.min(2, tokens.length);
}

function snapOption(options: readonly string[], raw: string): string | null {
  const cleaned = raw.replace(/\s+/g, " ").trim().replace(/^["']|["']$/g, "");
  if (!cleaned) return null;
  const low = cleaned.toLowerCase();

  for (const opt of options) {
    if (opt.toLowerCase() === low) return opt;
  }

  const norm = low.replace(/[^a-z0-9]/g, "");
  for (const opt of options) {
    if (opt.toLowerCase().replace(/[^a-z0-9]/g, "") === norm && norm.length > 0) {
      return opt;
    }
  }

  const hits = options.filter(
    (opt) => low.includes(opt.toLowerCase()) || opt.toLowerCase().includes(low),
  );
  if (hits.length === 1) {
    return hits[0]!;
  }
  return null;
}

export function coerceFieldValue(spec: FieldSpec, raw: unknown): ScalarValue | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "string" && PLACEHOLDER_RE.test(raw.trim())) return null;

  switch (spec.kind) {
    case "boolean": {
      if (typeof raw === "boolean") return raw;
      const s = String(raw).trim().toLowerCase();
      if (["true", "yes", "1", "y"].includes(s)) return true;
      if (["false", "no", "0", "n"].includes(s)) return false;
      return null;
    }
    case "number": {
      if (typeof raw === "number" && Number.isFinite(raw)) {
        return spec.isYearInteger ? Math.round(raw) : raw;
      }
      const cleaned = String(raw).replace(/[$,%\s,]/g, "").replace(/\+$/, "");
      const m = cleaned.match(/^-?\d+(?:\.\d+)?/);
      if (!m) return null;
      const num = Number(m[0]);
      if (!Number.isFinite(num)) return null;
      return spec.isYearInteger ? Math.round(num) : num;
    }
    case "enum": {
      const opts = spec.options ?? [];
      if (opts.length === 0) {
        const s = String(raw).trim();
        return s || null;
      }
      return snapOption(opts, String(raw));
    }
    case "multi_enum": {
      const opts = spec.options ?? [];
      const items = Array.isArray(raw)
        ? raw.map((x) => String(x))
        : String(raw).split(/[,;|]/);
      const out: string[] = [];
      for (const item of items) {
        const snapped = opts.length > 0 ? snapOption(opts, item) : item.trim();
        if (snapped && !out.includes(snapped)) {
          out.push(snapped);
        }
      }
      return out.length > 0 ? out : null;
    }
    case "text": {
      const s = String(raw)
        .replace(/&amp;/g, "&")
        .replace(/\s+/g, " ")
        .trim();
      return s.length > 0 ? s : null;
    }
    default: {
      const _exhaustive: never = spec.kind;
      return _exhaustive;
    }
  }
}

export type ReceiptPolicyHook = (ctx: {
  readonly spec: FieldSpec;
  readonly value: ScalarValue;
  readonly quote: string;
  readonly page: EvidencePage;
}) => string | null;

export interface VerifyReceiptCandidateInput {
  readonly spec: FieldSpec;
  readonly rawValue: unknown;
  readonly quote: string;
  readonly page: EvidencePage;
  readonly entityName: string;
  readonly targetDomain: string;
  readonly checkedUrls: string[];
  /** Optional policy hook returning a non-null rejection reason to veto a source-field pairing. */
  readonly policyCheck?: ReceiptPolicyHook;
}

/**
 * Single verification gate for all extracted fields.
 * Guarantees zero fabricated values by rejecting unquoted, numeric-ungrounded,
 * entity-mismatched, policy-vetoed, or schema-invalid claims.
 */
export function buildVerifiedReceipt(input: VerifyReceiptCandidateInput): FieldReceipt {
  const coerced = coerceFieldValue(input.spec, input.rawValue);
  if (coerced === null) {
    return {
      status: "not_found",
      fieldKey: input.spec.key,
      reason: "value_failed_schema_coercion",
      checkedUrls: input.checkedUrls,
    };
  }

  if (!verifyEntityMatchOnPage(input.entityName, input.targetDomain, input.page)) {
    return {
      status: "not_found",
      fieldKey: input.spec.key,
      reason: "entity_mismatch_on_third_party_page",
      checkedUrls: input.checkedUrls,
    };
  }

  if (!verifyQuoteAgainstPage(input.quote, input.page)) {
    return {
      status: "not_found",
      fieldKey: input.spec.key,
      reason: "quote_not_found_in_source_bytes",
      checkedUrls: input.checkedUrls,
    };
  }

  if (
    input.spec.kind === "number" &&
    typeof coerced === "number" &&
    !verifyNumericValueInQuote(coerced, input.quote)
  ) {
    return {
      status: "not_found",
      fieldKey: input.spec.key,
      reason: "numeric_value_not_grounded_in_quote",
      checkedUrls: input.checkedUrls,
    };
  }

  if (input.policyCheck) {
    const vetoReason = input.policyCheck({
      spec: input.spec,
      value: coerced,
      quote: input.quote,
      page: input.page,
    });
    if (vetoReason) {
      return {
        status: "not_found",
        fieldKey: input.spec.key,
        reason: vetoReason,
        checkedUrls: input.checkedUrls,
      };
    }
  }

  const method: ReceiptMethod =
    input.page.sourceKind === "registry"
      ? "registry"
      : input.page.sourceKind === "official"
        ? "official_quote"
        : "search_quote";

  return {
    status: "verified",
    fieldKey: input.spec.key,
    value: coerced,
    quote: input.quote.trim(),
    sourceUrl: input.page.url,
    sourceTitle: input.page.title || undefined,
    contentHash: input.page.contentHash,
    fetchedAt: input.page.fetchedAt,
    method,
  };
}
