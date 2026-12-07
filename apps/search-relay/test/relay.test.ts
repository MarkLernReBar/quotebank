import { describe, expect, it } from "vitest";
import {
  RELAY_SIGNATURE_HEADER,
  RELAY_TIMESTAMP_HEADER,
  signRelayRequest,
} from "@quotebank/core/search";
import { MAX_RELAY_BODY_BYTES, handleSearchRelayRequest } from "../src/handler.js";

describe("Hardened Search Relay handler (HMAC + dual-secret + payload cap + zero wildcard CORS)", () => {
  it("rejects unauthorized requests, legacy Bearer by default, tampered bodies, stale timestamps, and OPTIONS CORS", async () => {
    const body = JSON.stringify({ query: "ohio hvac" });

    // Unconfigured secret fails closed with 503
    const unconfiguredReq = new Request("https://relay.example/api/search-iad", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
    });
    expect((await handleSearchRelayRequest(unconfiguredReq, { region: "iad1" })).status).toBe(503);

    // Legacy Bearer rejected by default (HMAC required)
    const bearerReq = new Request("https://relay.example/api/search-iad", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer expected-secret" },
      body,
    });
    expect(
      (await handleSearchRelayRequest(bearerReq, { secret: "expected-secret", region: "iad1" })).status,
    ).toBe(401);

    // Browser CORS preflight rejected (server-to-server only)
    const optionsReq = new Request("https://relay.example/api/search-iad", { method: "OPTIONS" });
    const optionsRes = await handleSearchRelayRequest(optionsReq, {
      secret: "expected-secret",
      region: "iad1",
    });
    expect(optionsRes.status).toBe(405);
    expect(optionsRes.headers.get("Access-Control-Allow-Origin")).toBeNull();

    // Tampered body rejected
    const signed = await signRelayRequest("expected-secret", body, 1_700_000_000);
    const tamperedReq = new Request("https://relay.example/api/search-iad", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        [RELAY_TIMESTAMP_HEADER]: signed.timestamp,
        [RELAY_SIGNATURE_HEADER]: signed.signature,
      },
      body: JSON.stringify({ query: "tampered query" }),
    });
    expect(
      (
        await handleSearchRelayRequest(tamperedReq, {
          secret: "expected-secret",
          region: "iad1",
          nowSec: 1_700_000_010,
        })
      ).status,
    ).toBe(401);

    // Expired timestamp (>60s skew) rejected
    const staleReq = new Request("https://relay.example/api/search-iad", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        [RELAY_TIMESTAMP_HEADER]: signed.timestamp,
        [RELAY_SIGNATURE_HEADER]: signed.signature,
      },
      body,
    });
    expect(
      (
        await handleSearchRelayRequest(staleReq, {
          secret: "expected-secret",
          region: "iad1",
          nowSec: 1_700_000_200,
        })
      ).status,
    ).toBe(401);
  });

  it("enforces the 8 KB body cap and Zod request schema validation", async () => {
    const oversizedBody = JSON.stringify({ query: "x".repeat(MAX_RELAY_BODY_BYTES + 256) });
    const oversizedReq = new Request("https://relay.example/api/search-iad", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: oversizedBody,
    });
    const oversizedRes = await handleSearchRelayRequest(oversizedReq, {
      secret: "expected-secret",
      region: "iad1",
    });
    expect(oversizedRes.status).toBe(413);

    const badPayload = JSON.stringify({ query: "", maxResults: 999 });
    const signedBad = await signRelayRequest("expected-secret", badPayload, 1_700_000_000);
    const badReq = new Request("https://relay.example/api/search-iad", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        [RELAY_TIMESTAMP_HEADER]: signedBad.timestamp,
        [RELAY_SIGNATURE_HEADER]: signedBad.signature,
      },
      body: badPayload,
    });
    const badRes = await handleSearchRelayRequest(badReq, {
      secret: "expected-secret",
      region: "iad1",
      nowSec: 1_700_000_005,
    });
    expect(badRes.status).toBe(400);
  });

  it("authenticates HMAC-SHA256 + dual-secret rotation and fails over across engines", async () => {
    let callCount = 0;
    const mockFetch: typeof fetch = async (input) => {
      callCount += 1;
      const url = String(input);
      if (url.includes("bing.com")) {
        return new Response("<title>Captcha</title><div class='cf-turnstile'></div>", { status: 200 });
      }
      if (url.includes("duckduckgo.com")) {
        return new Response(
          `<div class="result results_links"><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fsummithvac.example%2F">Summit HVAC</a><a class="result__snippet">Commercial HVAC contractor in Ohio</a></div>`,
          { status: 200 },
        );
      }
      return new Response(
        `<div class="dd algo algo-sr"><h3><a aria-label="Summit HVAC" href="https://r.search.yahoo.com/RU=https%3A%2F%2Fsummithvac.example%2F/RK=2">Summit HVAC</a></h3><div class="compText"><p>Commercial HVAC contractor</p></div></div>`,
        { status: 200 },
      );
    };

    const body = JSON.stringify({ query: "Summit HVAC Ohio", engine: "bing" });
    // Signed with secondary rotation secret (`secretNext`)
    const signed = await signRelayRequest("rotated-next-secret", body, 1_700_000_000);
    const req = new Request("https://relay.example/api/search-fra", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        [RELAY_TIMESTAMP_HEADER]: signed.timestamp,
        [RELAY_SIGNATURE_HEADER]: signed.signature,
      },
      body,
    });

    const res = await handleSearchRelayRequest(req, {
      secret: "primary-old-secret",
      secretNext: "rotated-next-secret",
      provider: "vercel",
      region: "fra1",
      nowSec: 1_700_000_005,
      fetchImpl: mockFetch,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("X-QuoteBank-Relay-Region")).toBe("fra1");
    expect(res.headers.get("X-QuoteBank-Auth-Mode")).toBe("hmac");

    const json = (await res.json()) as {
      ok: boolean;
      engineUsed: string;
      relayId: string;
      results: Array<{ url: string }>;
      attempts: Array<{ kind: string; engine: string }>;
    };
    expect(json.ok).toBe(true);
    expect(json.relayId).toBe("vercel-fra1");
    expect(json.engineUsed).toBe("ddg_html");
    expect(json.results[0]?.url).toBe("https://summithvac.example/");
    expect(json.attempts[0]).toMatchObject({ kind: "challenge", engine: "bing" });
    expect(callCount).toBe(2);
  });
});
