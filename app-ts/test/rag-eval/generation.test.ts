import { createServer, type Server } from "node:http";
import { afterAll, describe, expect, it } from "vitest";
import { createEvalGenerator, isRefusalAnswer } from "./src/generation.js";

/** 生成客户端单测：拒答判定、OpenAI 兼容请求、思考块清洗。 */

describe("isRefusalAnswer", () => {
  it("识别常见拒答，正常答案为 false", () => {
    expect(isRefusalAnswer("资料中没有相关信息，无法回答。")).toBe(true);
    expect(isRefusalAnswer("抱歉，我无法回答这个问题。")).toBe(true);
    expect(isRefusalAnswer("")).toBe(true);
    expect(isRefusalAnswer("北京是中国的首都。")).toBe(false);
  });
});

describe("createEvalGenerator", () => {
  const servers: Server[] = [];
  afterAll(() => {
    for (const server of servers) server.close();
  });

  it("按 OpenAI 兼容协议请求并解析答案/token 用量", async () => {
    let requestPath = "";
    let requestBody: Record<string, unknown> = {};
    const server = createServer((req, res) => {
      requestPath = req.url ?? "";
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        requestBody = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [{ message: { content: "<think>思考</think>答案" } }],
            usage: { prompt_tokens: 11, completion_tokens: 3 },
          }),
        );
      });
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;

    const generator = createEvalGenerator({
      enabled: true,
      model: "qwen3.5:4b",
      baseUrl: "http://127.0.0.1:" + port + "/v1",
      apiKey: "ollama",
      maxContextChars: 1000,
      maxTokens: 64,
      temperature: 0,
      timeoutMs: 5000,
    });
    const result = await generator.generate({
      query: "问题",
      answerable: true,
      documents: [{ text: "资料正文", metadata: {} } as never],
    });

    expect(requestPath).toBe("/v1/chat/completions");
    expect(requestBody.model).toBe("qwen3.5:4b");
    expect(result.answer).toBe("答案");
    expect(result.contextChars).toBeGreaterThan(0);
    expect(result.promptTokens).toBe(11);
    expect(result.completionTokens).toBe(3);
  });
});
