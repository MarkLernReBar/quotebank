import { parse as parseHtml } from "node-html-parser";
import type { SearchEngineName, SearchHit } from "../contracts/index.js";

const HARD_CHALLENGE_PATTERNS: ReadonlyArray<{ readonly signal: string; readonly re: RegExp }> = [
  { signal: "captcha_title", re: /<title[^>]*>[^<]*(?:captcha|attention required|just a moment|robot check|access denied|security checkpoint)[^<]*<\/title>/i },
  { signal: "cf_interstitial", re: /cf_chl_opt|__cf_chl_tk|\/cdn-cgi\/challenge-platform\//i },
  { signal: "verify_human", re: /verify you are (?:a )?human|please confirm you are not a robot|unusual traffic from your computer/i },
  { signal: "ddg_anomaly", re: /anomaly-modal|bots use duckduckgo too|cc=botnet/i },
  { signal: "perimeterx", re: /px-captcha|_pxhd/i },
];

const EMBEDDED_CHALLENGE_WIDGET_PATTERNS: ReadonlyArray<{ readonly signal: string; readonly re: RegExp }> = [
  // Match actual Turnstile script/widget mounts, never bare JS allowlist strings like Bing's `"cf-turnstile-wrapper"`
  { signal: "cf_turnstile", re: /challenges\.cloudflare\.com\/turnstile|(?:class|id)=["'][^"']*\bcf-turnstile\b/i },
  { signal: "altcha_challenge", re: /altcha\.js|altcha-widget/i },
  { signal: "recaptcha", re: /www\.google\.com\/recaptcha|(?:class|id)=["'][^"']*\bg-recaptcha\b/i },
  { signal: "hcaptcha", re: /hcaptcha\.com\/1\/api\.js|(?:class|id)=["'][^"']*\bh-captcha\b/i },
];

const CHALLENGE_PATTERNS: ReadonlyArray<{ readonly signal: string; readonly re: RegExp }> = [
  ...HARD_CHALLENGE_PATTERNS,
  ...EMBEDDED_CHALLENGE_WIDGET_PATTERNS,
];

const NO_RESULTS_MARKERS: Record<SearchEngineName, ReadonlyArray<RegExp>> = {
  ddg_html: [
    /no results\.?/i,
    /no more results/i,
    /class=["'][^"']*no-results[^"']*["']/i,
  ],
  ddg: [
    /no results\.?/i,
    /no more results/i,
    /class=["'][^"']*no-results[^"']*["']/i,
  ],
  bing: [
    /there are no results for/i,
    /class=["'][^"']*b_no[^"']*["']/i,
    /check your spelling or try different keywords/i,
  ],
  bing_news: [/<rss[\s>]|<channel[\s>]/i],
  google_news: [/<rss[\s>]|<channel[\s>]/i],
  yahoo: [
    /we did not find results for/i,
    /no results were found for/i,
    /check your spelling or try a different search/i,
  ],
  aol: [
    /we did not find results for/i,
    /no results were found for/i,
  ],
};

export function detectHardChallengeSignals(html: string): string[] {
  if (!html) return [];
  const signals: string[] = [];
  for (const { signal, re } of HARD_CHALLENGE_PATTERNS) {
    if (re.test(html)) {
      signals.push(signal);
    }
  }
  return signals;
}

export function detectChallengeSignals(html: string): string[] {
  if (!html) return [];
  const signals: string[] = [];
  for (const { signal, re } of CHALLENGE_PATTERNS) {
    if (re.test(html)) {
      signals.push(signal);
    }
  }
  return signals;
}

/**
 * Distinguishes actual CAPTCHA/WAF interstitial gates from full content pages that merely
 * load reCAPTCHA/hCaptcha/Turnstile scripts inside a newsletter or contact form.
 */
export function detectInterstitialChallengeSignals(
  html: string,
  readableCharCount: number,
): string[] {
  if (!html) return [];
  const signals: string[] = [];
  for (const { signal, re } of HARD_CHALLENGE_PATTERNS) {
    if (re.test(html)) {
      signals.push(signal);
    }
  }
  if (readableCharCount < 1_200) {
    for (const { signal, re } of EMBEDDED_CHALLENGE_WIDGET_PATTERNS) {
      if (re.test(html)) {
        signals.push(signal);
      }
    }
  }
  return signals;
}

export function hasExplicitNoResultsMarker(engine: SearchEngineName, html: string): boolean {
  if (!html) return false;
  return NO_RESULTS_MARKERS[engine].some((re) => re.test(html));
}

function decodeBase64UrlToUtf8(b64url: string): string | null {
  try {
    const normalized = b64url.replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  } catch {
    return null;
  }
}

export function unwrapBingUrl(rawUrl: string): string {
  const cleaned = rawUrl.replace(/&amp;/g, "&").trim();
  if (!cleaned.startsWith("https://www.bing.com/ck/a?")) {
    return cleaned;
  }
  try {
    const parsed = new URL(cleaned);
    const encoded = parsed.searchParams.get("u");
    if (!encoded || encoded.length <= 2) return cleaned;
    const decoded = decodeBase64UrlToUtf8(encoded.slice(2));
    if (decoded && /^https?:\/\//i.test(decoded)) {
      return decoded;
    }
    return cleaned;
  } catch {
    return cleaned;
  }
}

export function unwrapBingNewsUrl(rawUrl: string): string {
  const cleaned = rawUrl.replace(/&amp;/g, "&").trim();
  try {
    const parsed = new URL(cleaned);
    if (
      /(?:^|\.)bing\.com$/i.test(parsed.hostname) &&
      parsed.pathname.toLowerCase().includes("apiclick")
    ) {
      const target = parsed.searchParams.get("url");
      if (target && /^https?:\/\//i.test(target)) {
        return target;
      }
    }
    return cleaned;
  } catch {
    return cleaned;
  }
}

export function unwrapYahooUrl(rawUrl: string): string {
  const ruMatch = rawUrl.match(/\/RU=(https?%3[aA]%2[fF]%2[fF][^/]*?)(?:\/|$)/);
  if (ruMatch?.[1]) {
    try {
      return decodeURIComponent(ruMatch[1]);
    } catch {
      return ruMatch[1];
    }
  }
  return rawUrl;
}

export function unwrapDdgUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl, "https://duckduckgo.com");
    const uddg = parsed.searchParams.get("uddg");
    if (uddg && /^https?:\/\//i.test(uddg)) {
      return uddg;
    }
    return parsed.toString();
  } catch {
    return rawUrl;
  }
}

function cleanText(input: string): string {
  return input
    .replace(/\s+/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .trim();
}

function isValidHttpUrl(candidate: string): boolean {
  try {
    const u = new URL(candidate);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

export function parseBingHtml(html: string, maxResults = 10): SearchHit[] {
  const root = parseHtml(html);
  const results: SearchHit[] = [];
  const seen = new Set<string>();

  for (const item of root.querySelectorAll("li.b_algo")) {
    const link = item.querySelector("h2 a[href]");
    if (!link) continue;
    const href = unwrapBingUrl(link.getAttribute("href") ?? "");
    const title = cleanText(link.text);
    if (!title || !isValidHttpUrl(href) || seen.has(href)) continue;

    const caption =
      item.querySelector(".b_caption p") ??
      item.querySelector(".b_algoSlug") ??
      item.querySelector(".b_paractl") ??
      item.querySelector("p");
    const snippet = cleanText(caption?.text ?? "").slice(0, 450);

    seen.add(href);
    results.push({ title, url: href, snippet });
    if (results.length >= maxResults) break;
  }
  return results;
}

export function parseYahooOrAolHtml(html: string, maxResults = 10): SearchHit[] {
  const results: SearchHit[] = [];
  const seen = new Set<string>();
  const root = parseHtml(html);

  const cards = root.querySelectorAll(".algo-sr, .dd.algo");
  for (const card of cards) {
    const anchor = card.querySelector("h3 a[href], a[href*='/RU=']");
    if (!anchor) continue;
    const rawHref = anchor.getAttribute("href") ?? "";
    const href = unwrapYahooUrl(rawHref);
    if (!isValidHttpUrl(href)) continue;
    if (/(?:yahoo|aol|oath|bing)\.com/i.test(new URL(href).hostname)) continue;
    if (seen.has(href)) continue;

    const ariaLabel = anchor.getAttribute("aria-label");
    const title = cleanText(ariaLabel || anchor.text).replace(/,\s*carousel\s*$/i, "").trim();
    const snippetNode = card.querySelector(".compText p, p.lh-16, p");
    const snippet = cleanText(snippetNode?.text ?? "").slice(0, 450);

    if (!title && !snippet) continue;
    seen.add(href);
    results.push({ title: title || href, url: href, snippet });
    if (results.length >= maxResults) break;
  }

  return results;
}

export function parseDdgLiteHtml(html: string, maxResults = 10): SearchHit[] {
  const results: SearchHit[] = [];
  const seen = new Set<string>();
  const root = parseHtml(html);

  // Supports DDG HTML (/html/) wrapped blocks
  const blocks = root.querySelectorAll(".result, .web-result");
  for (const block of blocks) {
    const link = block.querySelector("a.result__a[href], a.result-link[href]");
    if (!link) continue;
    const href = unwrapDdgUrl(link.getAttribute("href") ?? "");
    if (!isValidHttpUrl(href)) continue;
    if (/duckduckgo\.com/i.test(new URL(href).hostname)) continue;
    if (seen.has(href)) continue;

    const title = cleanText(link.text);
    const snipNode = block.querySelector(".result__snippet, .result-snippet");
    const snippet = cleanText(snipNode?.text ?? "").slice(0, 450);

    if (!title) continue;
    seen.add(href);
    results.push({ title, url: href, snippet });
    if (results.length >= maxResults) break;
  }

  // Supports DDG Lite (/lite/) table markup where a.result-link and td.result-snippet sit in adjacent rows
  if (results.length === 0) {
    const links = root.querySelectorAll("a.result-link[href]");
    const snippets = root.querySelectorAll("td.result-snippet");
    for (let i = 0; i < links.length; i += 1) {
      const link = links[i];
      if (!link) continue;
      const href = unwrapDdgUrl(link.getAttribute("href") ?? "");
      if (!isValidHttpUrl(href)) continue;
      if (/duckduckgo\.com/i.test(new URL(href).hostname)) continue;
      if (seen.has(href)) continue;

      const title = cleanText(link.text);
      const snippet = cleanText(snippets[i]?.text ?? "").slice(0, 450);
      if (!title) continue;
      seen.add(href);
      results.push({ title, url: href, snippet });
      if (results.length >= maxResults) break;
    }
  }

  return results;
}

function decodeXmlTagText(raw: string): string {
  const withoutCdata = raw.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");
  const decoded = withoutCdata
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&nbsp;/g, " ");
  return decoded.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}

function extractXmlTag(block: string, tag: string): string {
  const match = block.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, "i"));
  return match?.[1] ?? "";
}

export function parseBingNewsRss(xml: string, maxResults = 10): SearchHit[] {
  const results: SearchHit[] = [];
  const seen = new Set<string>();
  const itemMatches = xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi);
  for (const match of itemMatches) {
    const block = match[1] ?? "";
    const title = decodeXmlTagText(extractXmlTag(block, "title"));
    const rawLink = decodeXmlTagText(extractXmlTag(block, "link"));
    const url = unwrapBingNewsUrl(rawLink);
    if (!title || !isValidHttpUrl(url) || seen.has(url)) continue;

    const description = decodeXmlTagText(extractXmlTag(block, "description"));
    const pubDate = decodeXmlTagText(extractXmlTag(block, "pubDate"));
    const snippet = [description, pubDate ? `(${pubDate})` : ""].filter(Boolean).join(" ").slice(0, 450);

    seen.add(url);
    results.push({ title, url, snippet: snippet || title });
    if (results.length >= maxResults) break;
  }
  return results;
}

export function parseGoogleNewsRss(xml: string, maxResults = 10): SearchHit[] {
  const results: SearchHit[] = [];
  const seen = new Set<string>();
  const itemMatches = xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi);
  for (const match of itemMatches) {
    const block = match[1] ?? "";
    const title = decodeXmlTagText(extractXmlTag(block, "title"));
    const url = decodeXmlTagText(extractXmlTag(block, "link"));
    if (!title || !isValidHttpUrl(url) || seen.has(url)) continue;

    const description = decodeXmlTagText(extractXmlTag(block, "description"));
    const source = decodeXmlTagText(extractXmlTag(block, "source"));
    const pubDate = decodeXmlTagText(extractXmlTag(block, "pubDate"));
    const snippet = [description || title, source ? `Source: ${source}` : "", pubDate ? `(${pubDate})` : ""]
      .filter(Boolean)
      .join(" ")
      .slice(0, 450);

    seen.add(url);
    results.push({ title, url, snippet });
    if (results.length >= maxResults) break;
  }
  return results;
}

const DECOY_STOPWORDS = new Set([
  "the", "and", "for", "with", "from", "that", "this", "are", "was", "were",
  "into", "onto", "over", "under", "about", "near", "in", "on", "of", "to",
  "at", "by", "or", "an", "as", "is", "it", "be",
  "com", "org", "net", "io", "ai", "co", "us", "gov", "edu", "www",
  "inc", "llc", "corp", "ltd", "technologies", "technology", "systems", "solutions", "software",
]);

function stemSimple(tok: string): string {
  if (tok.length > 4 && tok.endsWith("ies")) return `${tok.slice(0, -3)}y`;
  if (tok.length > 3 && tok.endsWith("es")) return tok.slice(0, -2);
  if (tok.length > 3 && tok.endsWith("s")) return tok.slice(0, -1);
  return tok;
}

/**
 * Detects Bing/Yahoo first-word decoy SERPs (such as querying "commercial HVAC contractors Ohio"
 * and receiving a dictionary definition of "commercial", or querying "@acme.example" and
 * receiving "At sign - Wikipedia"), as well as ignored `site:<host>` operator pages.
 */
export function isDecoySerp(query: string, results: readonly SearchHit[]): boolean {
  if (!query || results.length === 0) return false;
  const sample = results.slice(0, 10);

  // 1. Check ignored `site:<domain>` operator
  const siteMatch = query.match(/(?:^|\s)site:(?:https?:\/\/)?(?:www\.)?([a-z0-9.-]+\.[a-z]{2,})/i);
  if (siteMatch?.[1]) {
    const reqDomain = siteMatch[1].toLowerCase();
    const anyOnSite = sample.some((hit) => {
      try {
        const host = new URL(hit.url).hostname.toLowerCase().replace(/^www\./, "");
        return host === reqDomain || host.endsWith(`.${reqDomain}`);
      } catch {
        return false;
      }
    });
    if (!anyOnSite) return true;
  }

  // 2. Check `@domain` decoy (e.g. engine returning "At sign - Wikipedia" for `"@acme.example"`)
  const atDomainMatch = query.match(/@([a-z0-9-]+)\.[a-z]{2,}/i);
  if (atDomainMatch?.[1]) {
    const brand = atDomainMatch[1].toLowerCase();
    const anyMatchesBrand = sample.some((hit) =>
      `${hit.title} ${hit.snippet} ${hit.url}`.toLowerCase().includes(brand),
    );
    if (!anyMatchesBrand) return true;
  }

  // 3. Check Bing/Yahoo first-word decoy pattern (zero overlap on query tail tokens)
  const stripped = query
    .replace(/(?:^|\s)-?(?:site|filetype|ext|intitle|inurl):(?:"[^"]+"|\S+)/gi, " ")
    .replace(/(?:^|\s)OR(?=\s|$)/g, " ")
    .replace(/(?:^|\s)-\S+/g, " ");
  const rawTokens = stripped.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  const meaningful = rawTokens.filter((t) => t.length >= 2 && !DECOY_STOPWORDS.has(t));
  if (meaningful.length < 3) return false;

  const firstToken = meaningful[0]!;
  const firstStem = stemSimple(firstToken);
  const tailTokens = new Set(
    meaningful.slice(1).filter((t) => t !== firstToken && stemSimple(t) !== firstStem),
  );
  if (tailTokens.size < 2) return false;
  const tailStems = new Set([...tailTokens].map(stemSimple));

  let firstOnlyCount = 0;
  let tailOverlapCount = 0;

  for (const hit of sample) {
    let urlText = "";
    try {
      const u = new URL(hit.url);
      const hostLabels = u.hostname.replace(/^www\./, "").split(".").slice(0, -1).join(" ");
      urlText = `${hostLabels} ${u.pathname}`;
    } catch {
      urlText = hit.url;
    }
    const rowTokens = new Set(`${hit.title} ${hit.snippet} ${urlText}`.toLowerCase().match(/[a-z0-9]+/g) ?? []);
    const rowStems = new Set([...rowTokens].map(stemSimple));

    const matchesTail =
      [...tailTokens].some((t) => rowTokens.has(t)) ||
      [...tailStems].some((s) => rowStems.has(s));
    if (matchesTail) {
      tailOverlapCount += 1;
      continue;
    }
    if (rowTokens.has(firstToken) || rowStems.has(firstStem)) {
      firstOnlyCount += 1;
    }
  }

  if (tailOverlapCount > 0) return false;
  return firstOnlyCount >= 1 && firstOnlyCount / sample.length >= 0.5;
}

export function parseSearchHtml(
  engine: SearchEngineName,
  html: string,
  maxResults = 10,
): SearchHit[] {
  switch (engine) {
    case "ddg_html":
    case "ddg":
      return parseDdgLiteHtml(html, maxResults);
    case "bing":
      return parseBingHtml(html, maxResults);
    case "bing_news":
      return parseBingNewsRss(html, maxResults);
    case "google_news":
      return parseGoogleNewsRss(html, maxResults);
    case "yahoo":
    case "aol":
      return parseYahooOrAolHtml(html, maxResults);
    default: {
      const _exhaustive: never = engine;
      return _exhaustive;
    }
  }
}
