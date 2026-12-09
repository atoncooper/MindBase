import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeAgentEvalConfig } from "./config.js";
import type { AgentEvalTask } from "./dataset.js";
import { AgentEvalLiveError, createHttpAgentRunner, parseSseDataStream } from "./live.js";

/** live HTTP 执行器 / SSE 解析单测（注入 fetch，零网络）。 */

const tempDirs: string[] = [];
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "agent-eval-live-"));
  tempDirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function config(overrides: Record<string, unknown> = {}) {
  return normalizeAgentEvalConfig(
    {
      version: 1,
      dataset: { path: "tasks.jsonl", replayDir: "replay" },
      live: { baseUrl: "http://app-ts.local:8000", path: "/chat/ask/stream", uid: "990001" },
      ...overrides,
    },
    { configPath: join(tempDir(), "agent-eval.config.yaml") },
  );
}

const task: AgentEvalTask = { id: "agent-001", task: "总结云盘文档", expect: { rules: ["text_non_empty"] } };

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

describe("createHttpAgentRunner", () => {
  it("POST live.path，带 X-Uid/session/question/agent_name，并产出帧", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      return streamResponse(['data: {"type":"chunk","content":"答案"}\n\n', 'data: {"type":"done"}\n\n']);
    }) as typeof fetch;

    const runner = createHttpAgentRunner({ config: config(), fetchImpl: fakeFetch });
    const frames = await collect(runner.run(task));

    expect(frames).toEqual([{ type: "chunk", content: "答案" }, { type: "done" }]);
    expect(calls[0]?.url).toBe("http://app-ts.local:8000/chat/ask/stream");
    const headers = calls[0]?.init?.headers as Record<string, string>;
    expect(headers["X-Uid"]).toBe("990001");
    const body = JSON.parse(String(calls[0]?.init?.body ?? "{}"));
    expect(body.question).toBe("总结云盘文档");
    expect(body.session_id).toBe("agent-eval-agent-001");
    expect(body.agent_name).toBe("main");
    expect(body.model).toBeUndefined();
  });

  it("配置 model 时透传", async () => {
    let body: Record<string, unknown> = {};
    const fakeFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      body = JSON.parse(String(init?.body ?? "{}"));
      return streamResponse(['data: {"type":"done"}\n\n']);
    }) as typeof fetch;
    const runner = createHttpAgentRunner({ config: config({ agent: { model: "z-ai/glm-5.3-flash" } }), fetchImpl: fakeFetch });
    await collect(runner.run(task));
    expect(body.model).toBe("z-ai/glm-5.3-flash");
  });

  it("HTTP 错误 / 网络错误 → 明确错误码", async () => {
    const httpError = (async () => new Response("oops", { status: 500 })) as typeof fetch;
    await expect(collect(createHttpAgentRunner({ config: config(), fetchImpl: httpError }).run(task))).rejects.toMatchObject({
      name: "AgentEvalLiveError",
      code: "live_http_error",
    });

    const networkError = (async () => {
      throw new Error("ECONNREFUSED");
    }) as typeof fetch;
    await expect(collect(createHttpAgentRunner({ config: config(), fetchImpl: networkError }).run(task))).rejects.toBeInstanceOf(AgentEvalLiveError);
  });
});
