import { handleSearchRelayRequest } from "./handler.js";

interface DenoGlobalLike {
  readonly env: { get(key: string): string | undefined };
  serve(handler: (req: Request) => Promise<Response> | Response): unknown;
}

/**
 * Deno Deploy multi-ASN entrypoint for QuoteBank Search Relay.
 * Shares the exact Web-Standards HMAC-SHA256 handler with Vercel, Cloudflare, and Fly.
 */
export function startDenoRelayServer(): void {
  const deno = (globalThis as unknown as { Deno?: DenoGlobalLike }).Deno;
  if (!deno) {
    throw new Error("startDenoRelayServer must run under the Deno runtime.");
  }

  deno.serve((request: Request) => {
    const url = new URL(request.url);
    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/api/health")) {
      const hasPrimary = Boolean(deno.env.get("QUOTEBANK_SEARCH_RELAY_SECRET")?.trim());
      const hasNext = Boolean(deno.env.get("QUOTEBANK_SEARCH_RELAY_SECRET_NEXT")?.trim());
      return Response.json(
        {
          ok: true,
          service: "quotebank-search-relay",
          provider: "deno",
          region: deno.env.get("DENO_REGION") || "deno-edge",
          configured: hasPrimary || hasNext,
          dualSecretActive: hasPrimary && hasNext,
          hmacRequired: deno.env.get("QUOTEBANK_RELAY_ALLOW_LEGACY_BEARER") !== "true",
        },
        { status: 200, headers: { "Cache-Control": "no-store" } },
      );
    }

    return handleSearchRelayRequest(request, {
      secret: deno.env.get("QUOTEBANK_SEARCH_RELAY_SECRET"),
      secretNext: deno.env.get("QUOTEBANK_SEARCH_RELAY_SECRET_NEXT"),
      provider: "deno",
      region: deno.env.get("DENO_REGION") || "deno-edge",
      allowLegacyBearer: deno.env.get("QUOTEBANK_RELAY_ALLOW_LEGACY_BEARER") === "true",
    });
  });
}

if (typeof (globalThis as unknown as { Deno?: unknown }).Deno !== "undefined") {
  startDenoRelayServer();
}
