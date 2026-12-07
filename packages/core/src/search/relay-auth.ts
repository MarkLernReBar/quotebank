/**
 * Canonical Web Crypto HMAC-SHA256 request signing and verification for QuoteBank search relays.
 * Shared across SearchRouter (Cloudflare Workers / Node) and apps/search-relay (Vercel / CF / Deno / Fly)
 * with replay-window protection and zero-downtime dual-secret rotation.
 */

export const RELAY_TIMESTAMP_HEADER = "X-QuoteBank-Timestamp";
export const RELAY_SIGNATURE_HEADER = "X-QuoteBank-Signature";
export const DEFAULT_MAX_REPLAY_SKEW_SEC = 60;

function toHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    out += (bytes[i] ?? 0).toString(16).padStart(2, "0");
  }
  return out;
}

/** Constant-time equality over SHA-256 digests so string length or prefix never leaks timing. */
export async function timingSafeStringEqual(a: string, b: string): Promise<boolean> {
  if (!a || !b) return false;
  const enc = new TextEncoder();
  const [da, db] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  const av = new Uint8Array(da);
  const bv = new Uint8Array(db);
  let diff = 0;
  for (let i = 0; i < av.length; i += 1) {
    diff |= (av[i] ?? 0) ^ (bv[i] ?? 0);
  }
  return diff === 0;
}

async function computeHmacSha256Hex(secret: string, payload: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(payload));
  return toHex(new Uint8Array(sig));
}

export async function signRelayRequest(
  secret: string,
  rawBody: string,
  timestampSec = Math.floor(Date.now() / 1000),
): Promise<{ readonly timestamp: string; readonly signature: string }> {
  const timestamp = String(timestampSec);
  const hex = await computeHmacSha256Hex(secret, `${timestamp}.${rawBody}`);
  return {
    timestamp,
    signature: `v1=${hex}`,
  };
}

export interface VerifyRelayAuthInput {
  readonly rawBody: string;
  readonly timestampHeader: string | null;
  readonly signatureHeader: string | null;
  readonly authHeader: string | null;
  readonly secrets: readonly string[];
  readonly maxSkewSec?: number;
  readonly nowSec?: number;
  readonly allowLegacyBearer?: boolean;
}

export interface VerifyRelayAuthResult {
  readonly ok: boolean;
  readonly mode?: "hmac" | "bearer";
  readonly reason?: string;
}

export async function verifyRelayRequest(
  input: VerifyRelayAuthInput,
): Promise<VerifyRelayAuthResult> {
  const activeSecrets = input.secrets.map((s) => s.trim()).filter(Boolean);
  if (activeSecrets.length === 0) {
    return { ok: false, reason: "relay_secret_unconfigured" };
  }

  const maxSkewSec = input.maxSkewSec ?? DEFAULT_MAX_REPLAY_SKEW_SEC;
  const nowSec = input.nowSec ?? Math.floor(Date.now() / 1000);

  if (input.signatureHeader || input.timestampHeader) {
    if (!input.signatureHeader || !input.timestampHeader) {
      return { ok: false, reason: "missing_hmac_headers" };
    }
    const tsNum = Number(input.timestampHeader.trim());
    if (!Number.isFinite(tsNum) || !/^\d{9,13}$/.test(input.timestampHeader.trim())) {
      return { ok: false, reason: "invalid_timestamp" };
    }
    if (Math.abs(nowSec - tsNum) > maxSkewSec) {
      return { ok: false, reason: "timestamp_out_of_window" };
    }
    const provided = input.signatureHeader.trim();
    if (!provided.startsWith("v1=")) {
      return { ok: false, reason: "unsupported_signature_version" };
    }
    for (const secret of activeSecrets) {
      const expected = `v1=${await computeHmacSha256Hex(secret, `${tsNum}.${input.rawBody}`)}`;
      if (await timingSafeStringEqual(provided, expected)) {
        return { ok: true, mode: "hmac" };
      }
    }
    return { ok: false, reason: "invalid_hmac_signature" };
  }

  if (input.allowLegacyBearer && input.authHeader) {
    for (const secret of activeSecrets) {
      if (await timingSafeStringEqual(input.authHeader, `Bearer ${secret}`)) {
        return { ok: true, mode: "bearer" };
      }
    }
    return { ok: false, reason: "invalid_bearer_token" };
  }

  return { ok: false, reason: "missing_hmac_signature" };
}
