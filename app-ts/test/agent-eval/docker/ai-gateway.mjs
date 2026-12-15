import http from "node:http";
import { readFileSync, existsSync } from "node:fs";
import { Readable } from "node:stream";

const PORT = Number(process.env.PORT || 8080);
const OPENCODE_BASE = (process.env.OPENCODE_GO_BASE_URL || "https://opencode.ai/inference/go/openai/v1").replace(/\/+$/, "");
const OLLAMA_BASE = (process.env.OLLAMA_BASE_URL || "http://host.docker.internal:11434/v1").replace(/\/+$/, "");
const KEY_FILE = process.env.OPENCODE_GO_API_KEY_FILE || "/run/secrets/opencode_go_key";
const SESSION_ID = process.env.OPENCODE_SESSION_ID || "ses_mindbase_agent_eval";

function readKey() {
  try {
    if (existsSync(KEY_FILE)) return readFileSync(KEY_FILE, "utf8").trim();
  } catch {}
  return (process.env.OPENCODE_GO_API_KEY || "").trim();
}

function json(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(text) });
  res.end(text);
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

async function proxy(req, res, target, headers) {
  const body = await readBody(req);
  const upstream = await fetch(target, { method: req.method, headers, body: body.length > 0 ? body : undefined });
  res.writeHead(upstream.status, {
    "content-type": upstream.headers.get("content-type") || "application/json",
    ...(upstream.headers.get("cache-control") ? { "cache-control": upstream.headers.get("cache-control") } : {}),
  });
  if (upstream.body) Readable.fromWeb(upstream.body).pipe(res);
  else res.end();
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || "/", "http://localhost");
    if (req.method === "GET" && url.pathname === "/health") {
      json(res, 200, { status: "ok", service: "agent-eval-ai-gateway" });
      return;
    }
    if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
      const key = readKey();
      if (!key) {
        json(res, 503, { error: { message: "OPENCODE_GO_API_KEY 未配置；请填写 test/agent-eval/docker/opencode_go_key.txt" } });
        return;
      }
      await proxy(req, res, OPENCODE_BASE + "/chat/completions", {
        "content-type": "application/json",
        authorization: "Bearer " + key,
        "user-agent": "mindbase-agent-eval/1.0",
        "x-opencode-session": SESSION_ID,
      });
      return;
    }
    if (req.method === "POST" && url.pathname === "/v1/embeddings") {
      await proxy(req, res, OLLAMA_BASE + "/embeddings", { "content-type": "application/json" });
      return;
    }
    json(res, 404, { error: { message: "not found: " + url.pathname } });
  } catch (err) {
    json(res, 502, { error: { message: err instanceof Error ? err.message : String(err) } });
  }
});

server.listen(PORT, "0.0.0.0", () => {
  console.log("[agent-eval-ai-gateway] listening on " + PORT);
});
