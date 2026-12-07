export const runtime = "nodejs";

export function GET(): Response {
  const hasPrimary = Boolean(process.env.QUOTEBANK_SEARCH_RELAY_SECRET?.trim());
  const hasNext = Boolean(process.env.QUOTEBANK_SEARCH_RELAY_SECRET_NEXT?.trim());
  return Response.json(
    {
      ok: true,
      service: "quotebank-search-relay",
      provider: "vercel",
      region: process.env.VERCEL_REGION || "local",
      configured: hasPrimary || hasNext,
      dualSecretActive: hasPrimary && hasNext,
      hmacRequired: process.env.QUOTEBANK_RELAY_ALLOW_LEGACY_BEARER !== "true",
      regionalEndpoints: [
        "/api/search-iad",
        "/api/search-sfo",
        "/api/search-cle",
        "/api/search-fra",
        "/api/search-lhr",
        "/api/search-sin",
      ],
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
