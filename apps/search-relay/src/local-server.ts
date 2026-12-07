import http from "node:http";
import { handleSearchRelayRequest } from "./handler.js";

const port = Number(process.env.PORT || 8788);
const host = process.env.HOST || "127.0.0.1";
const secret = process.env.QUOTEBANK_SEARCH_RELAY_SECRET || "local-dev-relay-secret";
const secretNext = process.env.QUOTEBANK_SEARCH_RELAY_SECRET_NEXT;
const provider = process.env.QUOTEBANK_RELAY_PROVIDER || (process.env.FLY_REGION ? "fly" : "node");
const region = process.env.QUOTEBANK_RELAY_REGION || process.env.FLY_REGION || "local";
const allowLegacyBearer = process.env.QUOTEBANK_RELAY_ALLOW_LEGACY_BEARER === "true";

const server = http.createServer(async (req, res) => {
  const url = `http://${host}:${port}${req.url || "/"}`;
  if (req.url === "/api/health" || req.url === "/") {
    res.writeHead(200, {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });
    res.end(
      JSON.stringify({
        ok: true,
        service: "quotebank-search-relay",
        provider,
        region,
        configured: Boolean(secret),
        dualSecretActive: Boolean(secret && secretNext),
        hmacRequired: !allowLegacyBearer,
      }),
    );
    return;
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.byteLength;
    if (totalBytes > 16_384) {
      res.writeHead(413, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "payload_too_large" }));
      return;
    }
    chunks.push(buf);
  }
  const body = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (typeof v === "string") headers.set(k, v);
  }

  const webReq = new Request(url, {
    method: req.method || "GET",
    headers,
    body: req.method === "GET" || req.method === "HEAD" ? undefined : body,
  });

  const webRes = await handleSearchRelayRequest(webReq, {
    secret,
    secretNext,
    provider,
    region,
    allowLegacyBearer,
  });

  res.writeHead(webRes.status, Object.fromEntries(webRes.headers.entries()));
  res.end(await webRes.text());
});

server.listen(port, host, () => {
  process.stdout.write(
    JSON.stringify({
      message: "quotebank-search-relay listening",
      provider,
      region,
      url: `http://${host}:${port}/api/search`,
    }) + "\n",
  );
});
