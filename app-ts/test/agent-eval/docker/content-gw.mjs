import http from "node:http";
import https from "node:https";
import { existsSync, readFileSync } from "node:fs";

/**
 * agent-eval content gateway: APISIX stand-in for the eval compose.
 *
 * Why: app-content-mcp normally calls app-content through APISIX, which
 * consumes `apikey` (key-auth) and injects `X-Internal-Key` via proxy-rewrite.
 * The eval compose intentionally has no APISIX, so direct app-content-mcp ->
 * app-content calls are rejected with 401 "invalid internal credentials".
 * This process forwards the request and injects the same header.
 *
 * Eval-only: the target is the internal app-content service and the shared
 * key comes from the compose environment. Never expose this to the host.
 */

const PORT = Number(process.env.PORT || 8080);
const TARGET = new URL(process.env.CONTENT_BASE_URL || "https://app-content:8004");
const INTERNAL_KEY = (process.env.CONTENT_INTERNAL_KEY || "").trim();
const CA_FILE = (process.env.CONTENT_CA_FILE || "").trim();

if (INTERNAL_KEY === "") {
  console.error("[content-gw] CONTENT_INTERNAL_KEY is required");
  process.exit(1);
}

let ca;
if (CA_FILE !== "") {
  try {
    ca = readFileSync(CA_FILE);
  } catch (err) {
    console.error("[content-gw] cannot read CONTENT_CA_FILE: " + CA_FILE + " (" + (err instanceof Error ? err.message : String(err)) + ")");
    process.exit(1);
  }
}

const agent = new https.Agent({ keepAlive: true, ...(ca ? { ca } : {}), rejectUnauthorized: ca !== undefined });

function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(text) });
  res.end(text);
}

function proxy(req, res) {
  const headers = { ...req.headers };
  delete headers.host;
  delete headers.connection;
  headers["x-internal-key"] = INTERNAL_KEY;

  const options = {
    protocol: TARGET.protocol,
    hostname: TARGET.hostname,
    port: TARGET.port || (TARGET.protocol === "https:" ? 443 : 80),
    path: req.url,
    method: req.method,
    headers,
    agent: TARGET.protocol === "https:" ? agent : undefined,
  };

  const upstream = (TARGET.protocol === "https:" ? https : http).request(options, (up) => {
    res.writeHead(up.statusCode || 502, up.headers);
    up.pipe(res);
  });
  upstream.on("error", (err) => {
    if (!res.headersSent) {
      sendJson(res, 502, { detail: "content-gw upstream error: " + (err instanceof Error ? err.message : String(err)) });
    } else {
      res.destroy();
    }
  });
  req.on("aborted", () => upstream.destroy());
  req.pipe(upstream);
}

const server = http.createServer((req, res) => {
  if (req.method === "GET" && req.url === "/health") {
    sendJson(res, 200, { status: "ok", service: "agent-eval-content-gw" });
    return;
  }
  proxy(req, res);
});

server.listen(PORT, "0.0.0.0", () => {
  console.log("[content-gw] listening on " + PORT + " -> " + TARGET.origin + (ca ? " (verified TLS)" : " (rejectUnauthorized=false, eval only)"));
});
