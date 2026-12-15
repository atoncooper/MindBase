import { afterEach, describe, expect, it } from "vitest";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeAgentEvalConfig, type LoadedAgentEvalConfig } from "./src/config.js";
import type { AgentEvalTask } from "./src/dataset.js";
import {
  AgentEvalLiveError,
  buildAgentEvalLiveRequestSpec,
  createHttpAgentRunner,
  parseSseDataStream,
} from "./src/live.js";

/** live 执行器单测：SSE 解析 + 本地 node:http 服务集成（零外部依赖、不测真实 TLS 证书）。 */

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "agent-eval-live-"));
  tempDirs.push(dir);
  return dir;
}

const servers: Server[] = [];
async function startServer(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<string> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("无法获取测试服务端口");
  return "http://127.0.0.1:" + address.port;
}

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function config(
  overrides: { live?: Record<string, unknown>; agent?: Record<string, unknown> } = {},
): LoadedAgentEvalConfig {
  const configPath = join(tempDir(), "agent-eval.config.yaml");
  return normalizeAgentEvalConfig(
    {
      version: 1,
      dataset: { path: "tasks.jsonl", replayDir: "replay" },
      live: {
        baseUrl: "http://127.0.0.1:1",
        path: "/chat/ask/stream",
        uid: "990001",
        ...(overrides.live ?? {}),
      },
      ...(overrides.agent ? { agent: overrides.agent } : {}),
    },
    { configPath },
  );
}

const task: AgentEvalTask = { id: "main-rag-chunking", task: "总结云盘文档", expect: { rules: ["text_non_empty"] } };

function streamResponse(chunks: string[], status = 200): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(body, { status, headers: { "content-type": "text/event-stream" } });
}

async function collect(frames: AsyncIterable<unknown>): Promise<unknown[]> {
  const out: unknown[] = [];
  for await (const frame of frames) out.push(frame);
  return out;
}

interface CapturedRequest {
  method?: string;
  url?: string;
  headers: IncomingMessage["headers"];
  body: string;
}

describe("parseSseDataStream", () => {
  it("跨 chunk 拼帧、忽略心跳/[DONE]/未知类型", async () => {
    const frames = await collect(
      parseSseDataStream(
        streamResponse([
          ": ping\n\n",
          'data: {"type":"chunk","content":"你"}\n\ndata: {"type":"rea',
          'soning","content":"思考"}\n\n',
          'data: [DONE]\n\n',
          'data: {"type":"mystery"}\n\n',
          'data: {"type":"done"}\n\n',
        ]).body as ReadableStream<Uint8Array>,
      ),
    );
    expect(frames).toEqual([
      { type: "chunk", content: "你" },
      { type: "reasoning", content: "思考" },
      { type: "done" },
    ]);
  });
});

describe("createHttpAgentRunner — 本地 HTTP 服务集成", () => {
  it("POST live.path：带 X-Uid/session/question/agent_name，跨 chunk 产出 SSE 帧", async () => {
    const requests: CapturedRequest[] = [];
    const baseUrl = await startServer((req, res) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk: string) => {
        body += chunk;
      });
      req.on("end", () => {
        requests.push({ method: req.method, url: req.url, headers: req.headers, body });
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(": ping\n\n");
        res.write('data: {"type":"chunk","content":"你"}\n\ndata: {"type":"rea');
        setTimeout(() => {
          res.write('soning","content":"思考"}\n\n');
          res.write('data: {"type":"done"}\n\n');
          res.end();
        }, 5);
      });
    });

    const runner = createHttpAgentRunner({ config: config({ live: { baseUrl } }), runId: "run1" });
    const frames = await collect(runner.run(task));

    expect(frames).toEqual([
      { type: "chunk", content: "你" },
      { type: "reasoning", content: "思考" },
      { type: "done" },
    ]);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.method).toBe("POST");
    expect(requests[0]?.url).toBe("/chat/ask/stream");
    expect(requests[0]?.headers["x-uid"]).toBe("990001");
    const body = JSON.parse(requests[0]?.body ?? "{}") as Record<string, unknown>;
    expect(body.question).toBe("总结云盘文档");
    expect(body.session_id).toBe("agent-eval-run1-main-rag-chunking");
    expect(body.agent_name).toBe("main");
    expect(body.model).toBeUndefined();
  });

  it("配置 model 与 task.agent 时透传", async () => {
    let body: Record<string, unknown> = {};
    const baseUrl = await startServer((req, res) => {
      let text = "";
      req.setEncoding("utf8");
      req.on("data", (chunk: string) => {
        text += chunk;
      });
      req.on("end", () => {
        body = JSON.parse(text) as Record<string, unknown>;
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end('data: {"type":"done"}\n\n');
      });
    });

    const runner = createHttpAgentRunner({
      config: config({ live: { baseUrl }, agent: { model: "z-ai/glm-5.3-flash" } }),
      runId: "run2",
    });
    await collect(runner.run({ ...task, agent: "note" }));

    expect(body.model).toBe("z-ai/glm-5.3-flash");
    expect(body.agent_name).toBe("note");
    expect(body.session_id).toBe("agent-eval-run2-main-rag-chunking");
  });

  it("未显式传 runId 时每次运行生成隔离 session", async () => {
    const bodies: Record<string, unknown>[] = [];
    const baseUrl = await startServer((req, res) => {
      let text = "";
      req.setEncoding("utf8");
      req.on("data", (chunk: string) => {
        text += chunk;
      });
      req.on("end", () => {
        bodies.push(JSON.parse(text) as Record<string, unknown>);
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end('data: {"type":"done"}\n\n');
      });
    });

    await collect(createHttpAgentRunner({ config: config({ live: { baseUrl } }) }).run(task));
    await collect(createHttpAgentRunner({ config: config({ live: { baseUrl } }) }).run(task));

    expect(String(bodies[0]?.session_id)).toMatch(/^agent-eval-[0-9a-f]{8}-main-rag-chunking$/);
    expect(bodies[1]?.session_id).not.toBe(bodies[0]?.session_id);
  });

  it("codingPlanModel 透传 coding_plan_model", async () => {
    let body: Record<string, unknown> = {};
    const baseUrl = await startServer((req, res) => {
      let text = "";
      req.setEncoding("utf8");
      req.on("data", (chunk: string) => {
        text += chunk;
      });
      req.on("end", () => {
        body = JSON.parse(text) as Record<string, unknown>;
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end('data: {"type":"done"}\n\n');
      });
    });

    const runner = createHttpAgentRunner({
      config: config({ live: { baseUrl }, agent: { codingPlanModel: "glm-5.3" } }),
    });
    await collect(runner.run(task));

    expect(body.coding_plan_model).toBe("glm-5.3");
    expect(body.model).toBeUndefined();
  });

  it("HTTP 非 2xx → live_http_error（带状态码与响应片段）", async () => {
    const baseUrl = await startServer((_req, res) => {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end("oops");
    });

    await expect(collect(createHttpAgentRunner({ config: config({ live: { baseUrl } }) }).run(task))).rejects.toMatchObject({
      name: "AgentEvalLiveError",
      code: "live_http_error",
      status: 500,
    });
  });

  it("连接失败 → live_request_failed", async () => {
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", () => resolve()));
    const address = probe.address();
    if (address === null || typeof address === "string") throw new Error("无法获取测试端口");
    await new Promise<void>((resolve) => probe.close(() => resolve()));

    await expect(
      collect(createHttpAgentRunner({ config: config({ live: { baseUrl: "http://127.0.0.1:" + address.port } }) }).run(task)),
    ).rejects.toMatchObject({ name: "AgentEvalLiveError", code: "live_request_failed" });
  });

  it("单任务 timeoutMs 超时 → live_request_failed", async () => {
    const baseUrl = await startServer(() => {
      // 不响应，等待 AbortSignal 超时
    });
    const runner = createHttpAgentRunner({ config: config({ live: { baseUrl, timeoutMs: 80 } }) });

    await expect(collect(runner.run(task))).rejects.toMatchObject({
      name: "AgentEvalLiveError",
      code: "live_request_failed",
    });
  });
});

describe("buildAgentEvalLiveRequestSpec", () => {
  it("https 注入 ca/rejectUnauthorized；未配置 TLS 时保持系统 CA 正常校验", () => {
    const caPath = join(tempDir(), "ca.pem");
    writeFileSync(caPath, "-----BEGIN CERTIFICATE-----\ntest\n-----END CERTIFICATE-----\n", "utf8");

    const httpsSpec = buildAgentEvalLiveRequestSpec(
      config({ live: { baseUrl: "https://127.0.0.1:8443", tls: { caFile: caPath, insecure: true } } }),
      "{}",
      AbortSignal.timeout(1000),
    );
    expect(httpsSpec.isHttps).toBe(true);
    expect(httpsSpec.url.href).toBe("https://127.0.0.1:8443/chat/ask/stream");
    expect(httpsSpec.options.hostname).toBe("127.0.0.1");
    expect(httpsSpec.options.port).toBe(8443);
    expect(httpsSpec.options.rejectUnauthorized).toBe(false);
    expect(String(httpsSpec.options.ca)).toContain("BEGIN CERTIFICATE");
    const headers = httpsSpec.options.headers as Record<string, string>;
    expect(headers["X-Uid"]).toBe("990001");

    const plainTlsSpec = buildAgentEvalLiveRequestSpec(
      config({ live: { baseUrl: "https://127.0.0.1:8443" } }),
      "{}",
      AbortSignal.timeout(1000),
    );
    expect(plainTlsSpec.options.ca).toBeUndefined();
    expect(plainTlsSpec.options.rejectUnauthorized).toBeUndefined();

    const httpSpec = buildAgentEvalLiveRequestSpec(
      config({ live: { baseUrl: "http://127.0.0.1:8000" } }),
      "{}",
      AbortSignal.timeout(1000),
    );
    expect(httpSpec.isHttps).toBe(false);
    expect(httpSpec.options.port).toBe(8000);
    expect(httpSpec.options.path).toBe("/chat/ask/stream");
  });

  it("caFile 不存在 → live_request_failed", () => {
    const missing = join(tempDir(), "missing-ca.pem");
    expect(() =>
      buildAgentEvalLiveRequestSpec(
        config({ live: { baseUrl: "https://127.0.0.1:8443", tls: { caFile: missing } } }),
        "{}",
        AbortSignal.timeout(1000),
      ),
    ).toThrowError(AgentEvalLiveError);
  });
});
