import { handleSearchRelayRequest } from "./handler.js";

export interface CloudflareRelayEnv {
  readonly QUOTEBANK_SEARCH_RELAY_SECRET?: string;
  readonly QUOTEBANK_SEARCH_RELAY_SECRET_NEXT?: string;
  readonly QUOTEBANK_RELAY_REGION?: string;
  readonly QUOTEBANK_RELAY_ALLOW_LEGACY_BEARER?: string;
}

/**
 * Multi-ASN Cloudflare Worker entrypoint for QuoteBank Search Relay.
 * Shares the identical HMAC-SHA256 + dual-secret handler with Vercel, Deno, and Fly.
 */
export default {
  async fetch(request: Request, env: CloudflareRelayEnv): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/api/health")) {
      const hasPrimary = Boolean(env.QUOTEBANK_SEARCH_RELAY_SECRET?.trim());
      const hasNext = Boolean(env.QUOTEBANK_SEARCH_RELAY_SECRET_NEXT?.trim());
      return Response.json(
        {
          ok: true,
          service: "quotebank-search-relay",
          provider: "cloudflare",
          region: env.QUOTEBANK_RELAY_REGION || "cf-edge",
          configured: hasPrimary || hasNext,
          dualSecretActive: hasPrimary && hasNext,
          hmacRequired: env.QUOTEBANK_RELAY_ALLOW_LEGACY_BEARER !== "true",
        },
        {
          status: 200,
          headers: {
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
            "X-Robots-Tag": "noindex, nofollow",
          },
        },
      );
    }

    return handleSearchRelayRequest(request, {
      secret: env.QUOTEBANK_SEARCH_RELAY_SECRET,
      secretNext: env.QUOTEBANK_SEARCH_RELAY_SECRET_NEXT,
      provider: "cloudflare",
      region: env.QUOTEBANK_RELAY_REGION || "cf-edge",
      allowLegacyBearer: env.QUOTEBANK_RELAY_ALLOW_LEGACY_BEARER === "true",
    });
  },
};
