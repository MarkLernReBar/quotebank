import { normalizeDomain, normalizeUrl, resolveFetch } from "../contracts/index.js";
import { DEFAULT_USER_AGENT, isSafePublicHttpUrl } from "./fetcher.js";

const SKIP_SITEMAP_CHILD_RE =
  /(?:post|blog|tag|category|author|archive|attachment|product-tag|video|image|news-sitemap|es-|fr-|de-|ja-|zh-|ko-|pt-|it-|nl-|pl-|ru-|ar-)/i;

const PRIORITY_SITEMAP_CHILD_RE =
  /(?:page|company|about|location|team|leadership|office|solution|service|career|press|newsroom|main|core)/i;

const SKIP_URL_PATH_RE =
  /\.(?:pdf|png|jpe?g|gif|svg|webp|ico|xml|json|zip|gz|mp4|mp3|avi|mov|css|js|woff2?|ttf|eot)(?:$|\?)|\/(?:wp-content|wp-json|tag|tags|category|categories|author|feed|page\/\d+|cart|checkout|login|signin|signup|register|privacy|terms|cookie|legal|gdpr|accessibility|sitemap|search)(?:[-_/]|$)|^\/(?:es|fr|de|ja|zh|ko|pt|it|nl|pl|ru|ar|sv|da|fi|no|tr|vi|th|id|cs|hu|ro|he|uk)(?:-[a-z]{2})?(?:\/|$)/i;

const HIGH_SIGNAL_PATH_RE =
  /\/(?:about|company|who-we-are|our-story|leadership|team|executives|management|board|founders|people|partners|attorneys|doctors|careers|jobs|integrations|customers|case-studies|clients|industries|solutions|products?|platform|services|pricing|locations?|offices?|branches|clinics|facilities|warehouses|fleet|press|newsroom|news|investors?|ir|security|trust|compliance|certifications|contact|faq)/i;

const sitemapCache = new Map<string, { urls: string[]; expiresAt: number }>();
const SITEMAP_TTL_MS = 1000 * 60 * 30;
const MAX_SITEMAP_CACHE = 500;
export const MAX_SITEMAP_XML_BYTES = 260_000;

export function clearSitemapCache(): void {
  sitemapCache.clear();
}

async function fetchXmlBounded(
  url: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<string | null> {
  if (!isSafePublicHttpUrl(url).ok) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      method: "GET",
      redirect: "follow",
      headers: {
        "User-Agent": DEFAULT_USER_AGENT,
        Accept: "application/xml,text/xml,text/plain;q=0.9,*/*;q=0.5",
      },
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const reader = res.body?.getReader();
    if (!reader) {
      const txt = await res.text();
      return txt.slice(0, MAX_SITEMAP_XML_BYTES);
    }
    const decoder = new TextDecoder();
    let out = "";
    while (out.length < MAX_SITEMAP_XML_BYTES) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) out += decoder.decode(value, { stream: true });
    }
    await reader.cancel().catch(() => {});
    return out.slice(0, MAX_SITEMAP_XML_BYTES);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export function extractLocEntriesFromXml(xml: string): {
  readonly isIndex: boolean;
  readonly locs: string[];
} {
  const isIndex = /<sitemapindex\b/i.test(xml);
  const locs: string[] = [];
  const seen = new Set<string>();
  const locRe = /<loc>\s*(?:<!\[CDATA\[)?\s*(https?:\/\/[^<\]]+?)\s*(?:\]\]>)?\s*<\/loc>/gi;
  let m: RegExpExecArray | null;
  while ((m = locRe.exec(xml)) !== null) {
    const raw = m[1]!
      .replace(/&amp;/gi, "&")
      .trim();
    if (!raw || seen.has(raw)) continue;
    seen.add(raw);
    locs.push(raw);
    if (locs.length >= 600) break;
  }
  return { isIndex, locs };
}

function isSameDomainOrAllowedHost(url: string, allowedHosts: ReadonlySet<string>): boolean {
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    const host = normalizeDomain(u.hostname);
    return [...allowedHosts].some((h) => host === h || host.endsWith(`.${h}`));
  } catch {
    return false;
  }
}

export function scoreSitemapUrl(url: string): number {
  try {
    const u = new URL(url);
    const path = u.pathname.toLowerCase();
    if (path === "/" || SKIP_URL_PATH_RE.test(path)) return -10;
    const isBlogLike = /\/(?:blog|articles?|insights|resources|events|webinars|changelog|docs)\//i.test(path);
    if (isBlogLike) return -5;
    const depth = path.split("/").filter(Boolean).length;
    let score = 0;
    if (HIGH_SIGNAL_PATH_RE.test(path)) score += 10;
    if (depth === 1) score += 4;
    else if (depth === 2) score += 2;
    else if (depth >= 4) score -= 3;
    return score;
  } catch {
    return -10;
  }
}

/**
 * Fetches `/sitemap.xml` (falling back to `robots.txt` Sitemap directives and `/sitemap_index.xml`)
 * within a 260 KB streaming cap, resolves up to 2 priority child sitemaps, and returns high-signal URLs.
 */
export async function fetchDomainSitemapUrls(
  domain: string,
  opts: {
    readonly fetchImpl?: typeof fetch;
    readonly extraOfficialHosts?: readonly string[];
    readonly maxUrls?: number;
    readonly timeoutMs?: number;
    readonly skipCache?: boolean;
  } = {},
): Promise<string[]> {
  const normDomain = normalizeDomain(domain);
  if (!normDomain || !normDomain.includes(".")) return [];

  if (!opts.skipCache) {
    const cached = sitemapCache.get(normDomain);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.urls;
    }
  }

  const fetchImpl = resolveFetch(opts.fetchImpl);
  const maxUrls = opts.maxUrls ?? 80;
  const timeoutMs = opts.timeoutMs ?? 3_500;

  const allowedHosts = new Set<string>([normDomain]);
  for (const h of opts.extraOfficialHosts ?? []) {
    const nh = normalizeDomain(h);
    if (nh) allowedHosts.add(nh);
  }

  const primaryHost = opts.extraOfficialHosts?.[0]
    ? normalizeDomain(opts.extraOfficialHosts[0]) || normDomain
    : normDomain;

  let rootXml = await fetchXmlBounded(`https://${primaryHost}/sitemap.xml`, fetchImpl, timeoutMs);
  if (!rootXml || !/<(?:urlset|sitemapindex)\b/i.test(rootXml)) {
    const robotsTxt = await fetchXmlBounded(`https://${primaryHost}/robots.txt`, fetchImpl, Math.min(timeoutMs, 2_500));
    if (robotsTxt) {
      const declaredSitemaps = [...robotsTxt.matchAll(/^\s*Sitemap:\s*(https?:\/\/\S+)/gim)]
        .map((m) => m[1]!.trim())
        .filter((u) => isSameDomainOrAllowedHost(u, allowedHosts) && !SKIP_SITEMAP_CHILD_RE.test(u));
      for (const smUrl of declaredSitemaps.slice(0, 2)) {
        const xml = await fetchXmlBounded(smUrl, fetchImpl, timeoutMs);
        if (xml && /<(?:urlset|sitemapindex)\b/i.test(xml)) {
          rootXml = xml;
          break;
        }
      }
    }
  }
  if (!rootXml || !/<(?:urlset|sitemapindex)\b/i.test(rootXml)) {
    rootXml = await fetchXmlBounded(`https://${primaryHost}/sitemap_index.xml`, fetchImpl, timeoutMs);
  }
  if (!rootXml || !/<(?:urlset|sitemapindex)\b/i.test(rootXml)) {
    if (!opts.skipCache) {
      if (sitemapCache.size >= MAX_SITEMAP_CACHE) {
        const oldest = sitemapCache.keys().next().value;
        if (oldest) sitemapCache.delete(oldest);
      }
      sitemapCache.set(normDomain, { urls: [], expiresAt: Date.now() + SITEMAP_TTL_MS });
    }
    return [];
  }

  const parsedRoot = extractLocEntriesFromXml(rootXml);
  const rawUrls: string[] = [];

  if (parsedRoot.isIndex) {
    const childSitemaps = parsedRoot.locs
      .filter((loc) => isSameDomainOrAllowedHost(loc, allowedHosts) && !SKIP_SITEMAP_CHILD_RE.test(loc))
      .map((loc) => ({
        loc,
        score: PRIORITY_SITEMAP_CHILD_RE.test(loc) ? 10 : 1,
      }))
      .sort((a, b) => b.score - a.score)
      .slice(0, 2);

    const childXmls = await Promise.all(
      childSitemaps.map((c) => fetchXmlBounded(c.loc, fetchImpl, timeoutMs)),
    );
    for (const cXml of childXmls) {
      if (!cXml) continue;
      const parsedChild = extractLocEntriesFromXml(cXml);
      if (!parsedChild.isIndex) {
        rawUrls.push(...parsedChild.locs);
      }
    }
  } else {
    rawUrls.push(...parsedRoot.locs);
  }

  const seen = new Set<string>();
  const scored: Array<{ url: string; score: number }> = [];
  for (const raw of rawUrls) {
    if (!isSameDomainOrAllowedHost(raw, allowedHosts)) continue;
    const norm = normalizeUrl(raw);
    if (seen.has(norm)) continue;
    seen.add(norm);
    const sc = scoreSitemapUrl(norm);
    if (sc < -2) continue;
    scored.push({ url: norm, score: sc });
  }

  scored.sort((a, b) => b.score - a.score || a.url.length - b.url.length);
  const urls = scored.slice(0, maxUrls).map((s) => s.url);

  if (!opts.skipCache) {
    if (sitemapCache.size >= MAX_SITEMAP_CACHE) {
      const oldest = sitemapCache.keys().next().value;
      if (oldest) sitemapCache.delete(oldest);
    }
    sitemapCache.set(normDomain, { urls, expiresAt: Date.now() + SITEMAP_TTL_MS });
  }
  return urls;
}
