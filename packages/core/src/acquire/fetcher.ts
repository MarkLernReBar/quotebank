import {
  normalizeDomain,
  normalizeUrl,
  resolveFetch,
  type EvidencePage,
} from "../contracts/index.js";
import { detectInterstitialChallengeSignals } from "../search/parsers.js";
import { extractDocumentFromHtml, sha256Hex } from "./html-to-markdown.js";
import type { PageBankPort } from "./page-bank.js";

export interface BrowserRenderPort {
  renderHtml(url: string): Promise<{ html: string; statusCode: number } | null>;
}

/**
 * Optional cluster-wide host politeness coordinator (such as Cloudflare Durable Objects)
 * returning how many milliseconds the caller should wait before hitting `hostname`.
 */
export interface HostPacerPort {
  reserveHostSlot(hostname: string, minIntervalMs: number): Promise<number>;
}

/** Minimal structural shape matching Cloudflare's native Worker `BROWSER` (`BrowserRun`) binding. */
export interface CloudflareBrowserBindingLike {
  quickAction(
    action: "content",
    options: {
      readonly url: string;
      readonly gotoOptions?: {
        readonly waitUntil?: "load" | "domcontentloaded" | "networkidle0" | "networkidle2";
        readonly timeout?: number;
      };
    },
  ): Promise<Response>;
}

export type FetchPageOutcome =
  | { readonly kind: "ok"; readonly page: EvidencePage; readonly fromBank: boolean }
  | { readonly kind: "blocked"; readonly url: string; readonly reason: string; readonly statusCode?: number }
  | { readonly kind: "error"; readonly url: string; readonly reason: string };

export interface PageFetcherPort {
  fetchPage(
    url: string,
    opts?: { readonly targetDomain?: string; readonly allowBrowserFallback?: boolean },
  ): Promise<FetchPageOutcome>;
}

export const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (compatible; QuoteBankBot/1.0; +https://github.com/MarkLernReBar/quotebank)";

export const MAX_RESPONSE_BYTES = 600_000;
export const MAX_REDIRECT_HOPS = 4;

/**
 * SSRF guard blocking private, loopback, link-local, metadata, obfuscated numeric/octal/hex IPv4,
 * NAT64/6to4/ULA/link-local IPv6, URL credentials, and non-HTTP(S) targets.
 */
export function isSafePublicHttpUrl(rawUrl: string): { ok: true; url: URL } | { ok: false; reason: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, reason: "invalid_url" };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, reason: `disallowed_protocol:${parsed.protocol}` };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, reason: "credentials_in_url_disallowed" };
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host === "metadata.google.internal" ||
    host === "metadata.azure.internal" ||
    host === "instance-data"
  ) {
    return { ok: false, reason: "ssrf_blocked_local_host" };
  }

  if (/^(?:0x[0-9a-f]+|\d+)$/i.test(host)) {
    return { ok: false, reason: "ssrf_blocked_numeric_ip" };
  }
  const rawParts = host.split(".");
  if (
    rawParts.length >= 2 &&
    rawParts.length <= 4 &&
    rawParts.every((p) => /^(?:0x[0-9a-f]+|0[0-7]+|\d+)$/i.test(p))
  ) {
    const octets = rawParts.map((p) =>
      /^0x/i.test(p) ? parseInt(p, 16) : /^0[0-7]+$/.test(p) ? parseInt(p, 8) : Number(p),
    );
    if (octets.length < 4 || octets.some((o) => !Number.isFinite(o) || o < 0 || o > 255)) {
      return { ok: false, reason: "ssrf_blocked_obfuscated_ipv4" };
    }
    const [a, b, c] = octets as [number, number, number, number];
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0 && (c === 0 || c === 2)) ||
      (a === 198 && (b === 18 || b === 19)) ||
      (a === 100 && b >= 64 && b <= 127) ||
      a >= 224
    ) {
      return { ok: false, reason: "ssrf_blocked_private_ipv4" };
    }
  }

  if (host.includes(":")) {
    const isBlockedV6 =
      host.startsWith("::") ||
      /^0+(?::0+){5,7}:/i.test(host) ||
      /^fe[89ab][0-9a-f]:/i.test(host) ||
      /^f[cd][0-9a-f]{2}:/i.test(host) ||
      /^ff[0-9a-f]{2}:/i.test(host) ||
      /^64:ff9b(?::1)?:/i.test(host) ||
      /^2002:/i.test(host) ||
      /^100:/i.test(host) ||
      /^2001:db8:/i.test(host);
    if (isBlockedV6) {
      return { ok: false, reason: "ssrf_blocked_private_ipv6" };
    }
  }

  return { ok: true, url: parsed };
}

/**
 * Streams up to `maxBytes` from a Response body without buffering unbounded payloads in Worker memory.
 */
export async function readBoundedText(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) {
    return (await res.text()).slice(0, maxBytes);
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      const remaining = maxBytes - total;
      if (value.byteLength > remaining) {
        chunks.push(value.subarray(0, remaining));
        total += remaining;
        await reader.cancel();
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(merged);
}

const PARKING_OR_AGGREGATOR_REDIRECT_HOSTS = new Set([
  "godaddy.com",
  "afternic.com",
  "hugedomains.com",
  "sedoparking.com",
  "dan.com",
  "parkingcrew.net",
  "bodis.com",
  "facebook.com",
  "linkedin.com",
  "instagram.com",
  "twitter.com",
  "x.com",
  "yelp.com",
  "yellowpages.com",
  "youtube.com",
]);

export class HttpPageFetcher implements PageFetcherPort {
  private readonly pageBank: PageBankPort;
  private readonly browserRender?: BrowserRenderPort;
  private readonly hostPacer?: HostPacerPort;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly hostLastRequestMs = new Map<string, number>();
  private readonly minHostDelayMs: number;
  private readonly userAgent: string;

  constructor(opts: {
    readonly pageBank: PageBankPort;
    readonly browserRender?: BrowserRenderPort;
    readonly hostPacer?: HostPacerPort;
    readonly fetchImpl?: typeof fetch;
    readonly timeoutMs?: number;
    readonly minHostDelayMs?: number;
    readonly userAgent?: string;
  }) {
    this.pageBank = opts.pageBank;
    this.browserRender = opts.browserRender;
    this.hostPacer = opts.hostPacer;
    this.fetchImpl = resolveFetch(opts.fetchImpl);
    this.timeoutMs = opts.timeoutMs ?? 12_000;
    this.minHostDelayMs = opts.minHostDelayMs ?? 150;
    this.userAgent = opts.userAgent ?? DEFAULT_USER_AGENT;
  }

  private async waitForHostPoliteness(hostname: string): Promise<void> {
    if (this.hostPacer && hostname) {
      try {
        const waitMs = await this.hostPacer.reserveHostSlot(hostname, this.minHostDelayMs);
        if (waitMs > 0) {
          await new Promise((r) => setTimeout(r, Math.min(waitMs, 3_000)));
        }
        return;
      } catch {
        // Fall through to local isolate pacer on transient coordinator error
      }
    }
    const prev = this.hostLastRequestMs.get(hostname) ?? 0;
    const elapsed = Date.now() - prev;
    if (elapsed < this.minHostDelayMs) {
      await new Promise((r) => setTimeout(r, this.minHostDelayMs - elapsed));
    }
    this.hostLastRequestMs.set(hostname, Date.now());
  }

  async fetchPage(
    rawUrl: string,
    opts: { readonly targetDomain?: string; readonly allowBrowserFallback?: boolean } = {},
  ): Promise<FetchPageOutcome> {
    const normalized = normalizeUrl(rawUrl);
    const safety = isSafePublicHttpUrl(normalized);
    if (!safety.ok) {
      return { kind: "blocked", url: normalized, reason: safety.reason };
    }

    const cached = await this.pageBank.get(normalized);
    if (
      cached &&
      !(
        opts.allowBrowserFallback &&
        this.browserRender &&
        cached.fetchMethod === "http" &&
        cached.markdown.trim().length < 200
      )
    ) {
      return { kind: "ok", page: cached, fromBank: true };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      // Preserve raw URL (including trailing slash) for live HTTP redirects; use `normalized` for PageBank keys.
      let currentUrl = rawUrl.trim();
      let res: Response | null = null;

      // Manual redirect loop re-validating every hop against SSRF rules
      for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
        const hopSafety = isSafePublicHttpUrl(currentUrl);
        if (!hopSafety.ok) {
          return { kind: "blocked", url: currentUrl, reason: hopSafety.reason };
        }
        await this.waitForHostPoliteness(normalizeDomain(currentUrl));

        const attempt = await this.fetchImpl(currentUrl, {
          method: "GET",
          headers: {
            "User-Agent": this.userAgent,
            Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            "Accept-Language": "en-US,en;q=0.9",
          },
          redirect: "manual",
          signal: controller.signal,
        });

        if (attempt.status >= 300 && attempt.status < 400) {
          const location = attempt.headers.get("location");
          if (!location || hop === MAX_REDIRECT_HOPS) {
            return { kind: "error", url: currentUrl, reason: "redirect_limit_or_missing_location" };
          }
          currentUrl = new URL(location, currentUrl).toString();
          continue;
        }

        res = attempt;
        break;
      }

      if (!res) {
        return { kind: "error", url: normalized, reason: "no_response" };
      }

      if (res.status === 401 || res.status === 403 || res.status === 429) {
        return {
          kind: "blocked",
          url: currentUrl,
          reason: `http_${res.status}`,
          statusCode: res.status,
        };
      }

      if (!res.ok) {
        return {
          kind: "error",
          url: currentUrl,
          reason: `http_${res.status}`,
        };
      }

      const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
      if (
        contentType &&
        !contentType.includes("text/") &&
        !contentType.includes("html") &&
        !contentType.includes("xml")
      ) {
        return { kind: "error", url: currentUrl, reason: `unsupported_content_type:${contentType}` };
      }

      const html = await readBoundedText(res, MAX_RESPONSE_BYTES);
      if (
        (html.length < 3_500 &&
          /window\.location(?:\.href|\.replace)?\s*=?\s*\(?\s*["']\/lander["']/i.test(html)) ||
        (/\/lander(?:[/?#]|$)/i.test(res.url || currentUrl) && html.length < 5_000)
      ) {
        return { kind: "blocked", url: currentUrl, reason: "parked_domain", statusCode: res.status };
      }
      let doc = extractDocumentFromHtml(html, res.url || currentUrl);
      const challengeSignals = detectInterstitialChallengeSignals(html, doc.readableCharCount);
      if (challengeSignals.length > 0) {
        return {
          kind: "blocked",
          url: currentUrl,
          reason: `interactive_challenge:${challengeSignals.join(",")}`,
          statusCode: res.status,
        };
      }

      let fetchMethod: EvidencePage["fetchMethod"] = "http";

      if (doc.looksLikeJsShell && opts.allowBrowserFallback && this.browserRender) {
        const rendered = await this.browserRender.renderHtml(currentUrl);
        if (rendered && rendered.statusCode === 200 && rendered.html) {
          const renderedDoc = extractDocumentFromHtml(rendered.html, currentUrl);
          const renderedChallenges = detectInterstitialChallengeSignals(
            rendered.html,
            renderedDoc.readableCharCount,
          );
          if (renderedChallenges.length === 0 && renderedDoc.readableCharCount > doc.readableCharCount) {
            doc = renderedDoc;
            fetchMethod = "browser_render";
          }
        }
      }

      const finalUrl = normalizeUrl(res.url || currentUrl);
      const requestedHost = normalizeDomain(normalized);
      const finalHost = normalizeDomain(finalUrl);
      const finalRoot = finalHost.split(".").slice(-2).join(".");
      const targetNorm = opts.targetDomain ? normalizeDomain(opts.targetDomain) : "";
      const redirectedFromTarget =
        Boolean(targetNorm) &&
        (requestedHost === targetNorm || requestedHost.endsWith(`.${targetNorm}`)) &&
        !PARKING_OR_AGGREGATOR_REDIRECT_HOSTS.has(finalHost) &&
        !PARKING_OR_AGGREGATOR_REDIRECT_HOSTS.has(finalRoot);
      const isOfficial =
        Boolean(targetNorm) &&
        (finalHost === targetNorm || finalHost.endsWith(`.${targetNorm}`) || redirectedFromTarget);

      const contentHash = await sha256Hex(doc.markdown || html);
      const page: EvidencePage = {
        url: finalUrl,
        normalizedUrl: normalized,
        title: doc.title,
        markdown: doc.markdown,
        contentHash,
        fetchedAt: new Date().toISOString(),
        fetchMethod,
        statusCode: res.status,
        sourceKind: isOfficial ? "official" : "third_party",
        discoveredLinks: doc.discoveredLinks,
      };

      await this.pageBank.put(page);
      return { kind: "ok", page, fromBank: false };
    } catch (err) {
      return {
        kind: "error",
        url: normalized,
        reason: err instanceof Error ? err.message : String(err),
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * Native Cloudflare Workers Browser Rendering binding client (`env.BROWSER.quickAction("content", ...)`).
 * Eliminates external API tokens and REST hops when running inside Cloudflare Workers.
 */
export class CloudflareBindingBrowserRenderClient implements BrowserRenderPort {
  private readonly binding: CloudflareBrowserBindingLike;

  constructor(binding: CloudflareBrowserBindingLike) {
    this.binding = binding;
  }

  async renderHtml(url: string): Promise<{ html: string; statusCode: number } | null> {
    const safety = isSafePublicHttpUrl(url);
    if (!safety.ok) return null;
    if (typeof this.binding.quickAction !== "function") return null;
    try {
      const res = await this.binding.quickAction("content", {
        url,
        gotoOptions: { waitUntil: "networkidle2", timeout: 15_000 },
      });
      if (!res || !res.ok) return null;
      const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
      if (contentType.includes("application/json")) {
        const json = (await res.json()) as { success?: boolean; result?: string; html?: string };
        const html = typeof json.result === "string" ? json.result : typeof json.html === "string" ? json.html : "";
        if (!html) return null;
        return { html: html.slice(0, MAX_RESPONSE_BYTES), statusCode: 200 };
      }
      const html = await readBoundedText(res, MAX_RESPONSE_BYTES);
      return html ? { html, statusCode: 200 } : null;
    } catch {
      return null;
    }
  }
}

export class CloudflareBrowserRenderClient implements BrowserRenderPort {
  private readonly accountId: string;
  private readonly apiToken: string;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: {
    readonly accountId: string;
    readonly apiToken: string;
    readonly fetchImpl?: typeof fetch;
  }) {
    this.accountId = opts.accountId;
    this.apiToken = opts.apiToken;
    this.fetchImpl = resolveFetch(opts.fetchImpl);
  }

  async renderHtml(url: string): Promise<{ html: string; statusCode: number } | null> {
    const safety = isSafePublicHttpUrl(url);
    if (!safety.ok) return null;
    try {
      const endpoint = `https://api.cloudflare.com/client/v4/accounts/${this.accountId}/browser-rendering/content`;
      const res = await this.fetchImpl(endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.apiToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          url,
          gotoOptions: { waitUntil: "networkidle2", timeout: 15_000 },
        }),
      });
      if (!res.ok) return null;
      const json = (await res.json()) as { success?: boolean; result?: string };
      if (!json.success || typeof json.result !== "string") return null;
      return { html: json.result.slice(0, MAX_RESPONSE_BYTES), statusCode: 200 };
    } catch {
      return null;
    }
  }
}
