import { z } from "zod";
import {
  SearchEngineNameSchema,
  type SearchEngineName,
} from "@quotebank/core/contracts";
import {
  DEFAULT_ENGINES,
  RELAY_SIGNATURE_HEADER,
  RELAY_TIMESTAMP_HEADER,
  executeRelaySearch,
  timingSafeStringEqual,
  verifyRelayRequest,
} from "@quotebank/core/search";

export const MAX_RELAY_BODY_BYTES = 8_192;

const SearchRequestSchema = z.object({
  query: z.string().trim().min(1).max(400),
  engine: SearchEngineNameSchema.optional(),
  maxResults: z.number().int().min(1).max(25).default(10),
  region: z.string().trim().min(2).max(10).default("us-en"),
});

const SECURITY_HEADERS: Record<string, string> = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "X-Robots-Tag": "noindex, nofollow",
};

/** Constant-time Bearer token comparison for opt-in migration callers. */
export async function timingSafeBearerEqual(
  authHeader: string | null,
  expectedSecret: string,
): Promise<boolean> {
  if (!authHeader || !expectedSecret) return false;
  return timingSafeStringEqual(authHeader, `Bearer ${expectedSecret}`);
}

export interface RelayRuntimeEnv {
  readonly secret?: string;
  /** Optional secondary secret for zero-downtime key rotation. */
  readonly secretNext?: string;
  readonly region?: string;
  readonly provider?: string;
  /** Default false: require HMAC-SHA256 + timestamp replay window. Set true only during migration. */
  readonly allowLegacyBearer?: boolean;
  readonly maxSkewSec?: number;
  readonly nowSec?: number;
  readonly fetchImpl?: typeof fetch;
}

async function readBoundedRequestText(
  request: Request,
  maxBytes: number,
): Promise<{ ok: true; text: string } | { ok: false; reason: "payload_too_large" }> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > maxBytes) {
    return { ok: false, reason: "payload_too_large" };
  }
  if (!request.body) {
    const text = await request.text();
    if (new TextEncoder().encode(text).byteLength > maxBytes) {
      return { ok: false, reason: "payload_too_large" };
    }
    return { ok: true, text };
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return { ok: false, reason: "payload_too_large" };
      }
      chunks.push(value);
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
  return { ok: true, text: new TextDecoder("utf-8").decode(merged) };
}

/**
 * Hardened server-to-server search relay handler (Web Standards Request -> Response).
 * Runs identically on Vercel Node/Fluid Compute, Cloudflare Workers, Deno Deploy, Fly.io, and VPS.
 * - Zero wildcard CORS (relays are strictly Worker-to-relay, never browser-callable).
 * - Enforces 8 KB body cap, HMAC-SHA256 signed requests, 60s replay window, and dual-secret rotation.
 */
export async function handleSearchRelayRequest(
  request: Request,
  env: RelayRuntimeEnv,
): Promise<Response> {
  if (request.method !== "POST") {
    return Response.json(
      { error: "method_not_allowed" },
      { status: 405, headers: { ...SECURITY_HEADERS, Allow: "POST" } },
    );
  }

  const secrets = [env.secret ?? "", env.secretNext ?? ""].map((s) => s.trim()).filter(Boolean);
  if (secrets.length === 0) {
    return Response.json(
      { error: "relay_secret_unconfigured" },
      { status: 503, headers: SECURITY_HEADERS },
    );
  }

  const rawRead = await readBoundedRequestText(request, MAX_RELAY_BODY_BYTES);
  if (!rawRead.ok) {
    return Response.json(
      { error: "reason" in rawRead ? rawRead.reason : "payload_too_large" },
      { status: 413, headers: SECURITY_HEADERS },
    );
  }

  const auth = await verifyRelayRequest({
    rawBody: rawRead.text,
    timestampHeader: request.headers.get(RELAY_TIMESTAMP_HEADER),
    signatureHeader: request.headers.get(RELAY_SIGNATURE_HEADER),
    authHeader: request.headers.get("Authorization"),
    secrets,
    maxSkewSec: env.maxSkewSec,
    nowSec: env.nowSec,
    allowLegacyBearer: env.allowLegacyBearer ?? false,
  });
  if (!auth.ok) {
    return Response.json(
      { error: "unauthorized", reason: auth.reason },
      { status: 401, headers: SECURITY_HEADERS },
    );
  }

  let body: unknown;
  try {
    body = JSON.parse(rawRead.text);
  } catch {
    return Response.json(
      { error: "invalid_json" },
      { status: 400, headers: SECURITY_HEADERS },
    );
  }

  const parsed = SearchRequestSchema.safeParse(body);
  if (!parsed.success) {
    return Response.json(
      { error: "invalid_request", issues: parsed.error.issues },
      { status: 400, headers: SECURITY_HEADERS },
    );
  }

  const provider = env.provider || "vercel";
  const region = env.region || "default";
  const relayId = `${provider}-${region}`;

  const pick: SearchEngineName =
    parsed.data.engine ??
    DEFAULT_ENGINES[Math.floor(Date.now() / 1000) % DEFAULT_ENGINES.length] ??
    "bing";

  const result = await executeRelaySearch({
    query: parsed.data.query,
    relayId,
    preferredEngine: pick,
    maxResults: parsed.data.maxResults,
    region: parsed.data.region,
    fetchImpl: env.fetchImpl,
  });

  return Response.json(result, {
    status: result.ok ? 200 : 502,
    headers: {
      ...SECURITY_HEADERS,
      "X-QuoteBank-Relay-Provider": provider,
      "X-QuoteBank-Relay-Region": region,
      "X-QuoteBank-Auth-Mode": auth.mode ?? "hmac",
    },
  });
}

/** Factory for Vercel regionally pinned Fluid Compute / Node.js handlers. */
export function createVercelRegionalHandler(pinnedRegion?: string) {
  return async function POST(request: Request): Promise<Response> {
    return handleSearchRelayRequest(request, {
      secret: process.env.QUOTEBANK_SEARCH_RELAY_SECRET,
      secretNext: process.env.QUOTEBANK_SEARCH_RELAY_SECRET_NEXT,
      provider: "vercel",
      region: pinnedRegion || process.env.VERCEL_REGION || "default",
      allowLegacyBearer: process.env.QUOTEBANK_RELAY_ALLOW_LEGACY_BEARER === "true",
    });
  };
}
