import { describe, expect, it } from "vitest";
import {
  CloudflareBindingBrowserRenderClient,
  HttpPageFetcher,
  MemoryPageBank,
} from "../src/acquire/index.js";
import {
  RELAY_SIGNATURE_HEADER,
  RELAY_TIMESTAMP_HEADER,
  SearchRouter,
  signRelayRequest,
  timingSafeStringEqual,
  verifyRelayRequest,
} from "../src/search/index.js";

describe("Relay HMAC auth, browser binding, coordinator sync, and Workers fetch safety", () => {
  it("verifies Web Crypto HMAC-SHA256 signatures, dual-secret rotation, and replay skew limits", async () => {
    const body = JSON.stringify({ query: "ohio hvac" });
    const nowSec = 1_750_000_000;
    const signed = await signRelayRequest("next-rotated-secret", body, nowSec);

    const okRotated = await verifyRelayRequest({
      rawBody: body,
      timestampHeader: signed.timestamp,
      signatureHeader: signed.signature,
      authHeader: null,
      secrets: ["old-primary-secret", "next-rotated-secret"],
      nowSec: nowSec + 15,
    });
    expect(okRotated).toEqual({ ok: true, mode: "hmac" });

    const expired = await verifyRelayRequest({
      rawBody: body,
      timestampHeader: signed.timestamp,
      signatureHeader: signed.signature,
      authHeader: null,
      secrets: ["next-rotated-secret"],
      nowSec: nowSec + 120,
    });
    expect(expired).toEqual({ ok: false, reason: "timestamp_out_of_window" });

    const tampered = await verifyRelayRequest({
      rawBody: JSON.stringify({ query: "tampered" }),
      timestampHeader: signed.timestamp,
      signatureHeader: signed.signature,
      authHeader: null,
      secrets: ["next-rotated-secret"],
      nowSec: nowSec + 5,
    });
    expect(tampered).toEqual({ ok: false, reason: "invalid_hmac_signature" });

    expect(await timingSafeStringEqual("abc123", "abc123")).toBe(true);
    expect(await timingSafeStringEqual("abc123", "abc124")).toBe(false);
    expect(await timingSafeStringEqual("", "")).toBe(false);
  });

  it("renders via native Cloudflare BROWSER binding quickAction and invokes hostPacer", async () => {
    const hostCalls: string[] = [];
    const quickActionCalls: string[] = [];
    const binding = {
      async quickAction(action: "content", options: { url: string }) {
        quickActionCalls.push(`${action}:${options.url}`);
        return Response.json({
          success: true,
          result:
            "<html><head><title>Acme</title></head><body><h1>Acme Industrial HVAC</h1><p>Commercial mechanical contractor serving Ohio with 45 trucks and 3 branches.</p></body></html>",
        });
      },
    };
    const browserRender = new CloudflareBindingBrowserRenderClient(binding);
    const fetcher = new HttpPageFetcher({
      pageBank: new MemoryPageBank(),
      browserRender,
      hostPacer: {
        async reserveHostSlot(hostname) {
          hostCalls.push(hostname);
          return 0;
        },
      },
      fetchImpl: async () =>
        new Response('<html><body><div id="root"></div><script src="/app.js"></script></body></html>', {
          status: 200,
          headers: { "content-type": "text/html" },
        }),
    });

    const outcome = await fetcher.fetchPage("https://acme-hvac.example/", {
      targetDomain: "acme-hvac.example",
      allowBrowserFallback: true,
    });
    expect(outcome.kind).toBe("ok");
    if (outcome.kind === "ok") {
      expect(outcome.page.fetchMethod).toBe("browser_render");
      expect(outcome.page.markdown).toContain("45 trucks");
    }
    expect(hostCalls).toEqual(["acme-hvac.example"]);
    expect(quickActionCalls).toEqual(["content:https://acme-hvac.example/"]);
    // SSRF target must never reach native browser binding
    expect(await browserRender.renderHtml("http://169.254.169.254/")).toBeNull();
  });

  it("signs outbound SearchRouter relay requests with HMAC-SHA256, bypass header, and shared coordinator state", async () => {
    const recordedOutcomes: Array<{ key: string; ok: boolean }> = [];
    const seenHeaders: Array<Record<string, string>> = [];
    let verifiedHmac = false;

    const router = new SearchRouter({
      relayUrls: ["https://relay-a.example/api/search-iad", "https://relay-b.example/api/search"],
      relaySecret: "shared-hmac-secret",
      vercelProtectionBypass: "vercel-bypass-token",
      allowDirectFallback: false,
      coordinator: {
        async getCooldowns(keys): Promise<Record<string, number>> {
          const out: Record<string, number> = {};
          if (keys.includes("relay:https://relay-a.example/api/search-iad")) {
            out["relay:https://relay-a.example/api/search-iad"] = Date.now() + 30_000;
          }
          return out;
        },
        async recordOutcome(key, ok) {
          recordedOutcomes.push({ key, ok });
        },
        async reservePacingSlot() {
          return 0;
        },
      },
      fetchImpl: async (input, init) => {
        const url = String(input);
        const hdrs = (init?.headers ?? {}) as Record<string, string>;
        seenHeaders.push({ url, ...hdrs });
        const rawBody = String(init?.body ?? "");
        const check = await verifyRelayRequest({
          rawBody,
          timestampHeader: hdrs[RELAY_TIMESTAMP_HEADER] ?? null,
          signatureHeader: hdrs[RELAY_SIGNATURE_HEADER] ?? null,
          authHeader: hdrs.Authorization ?? null,
          secrets: ["shared-hmac-secret"],
        });
        verifiedHmac = check.ok && check.mode === "hmac";
        return Response.json({
          ok: true,
          relayId: "fly-iad",
          engineUsed: "bing",
          verifiedEmpty: false,
          results: [
            {
              title: "Northstar Logistics",
              url: "https://northstar.example/",
              snippet: "Fleet management software",
            },
          ],
          attempts: [],
        });
      },
    });

    const res = await router.search("fleet management software");
    expect(res.ok).toBe(true);
    expect(res.relayId).toBe("fly-iad");
    expect(seenHeaders[0]?.url).toBe("https://relay-b.example/api/search");
    expect(seenHeaders[0]?.["x-vercel-protection-bypass"]).toBe("vercel-bypass-token");
    expect(verifiedHmac).toBe(true);
    expect(
      recordedOutcomes.some((o) => o.key === "relay:https://relay-b.example/api/search" && o.ok),
    ).toBe(true);
  });

  it("never triggers Cloudflare Workers fetch Illegal invocation when using default globalThis.fetch", async () => {
    const originalFetch = globalThis.fetch;
    let calls = 0;
    const strictWorkersFetch = function (this: unknown): Promise<Response> {
      if (this !== globalThis) {
        throw new TypeError("Illegal invocation: function called with incorrect `this` reference.");
      }
      calls += 1;
      return Promise.resolve(
        new Response(
          "<html><head><title>AcmeCloud</title></head><body><h1>AcmeCloud Infrastructure</h1><p>Cloud infrastructure headquartered in Austin, Texas.</p></body></html>",
          { status: 200, headers: { "content-type": "text/html" } },
        ),
      );
    } as typeof fetch;

    globalThis.fetch = strictWorkersFetch;
    try {
      const fetcher = new HttpPageFetcher({ pageBank: new MemoryPageBank(), minHostDelayMs: 0 });
      const outcome = await fetcher.fetchPage("https://acmecloud.example/");
      expect(outcome.kind).toBe("ok");
      expect(calls).toBe(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
