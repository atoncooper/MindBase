import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { LoadedAgentEvalConfig } from "./config.js";
import type { AgentEvalTask } from "./dataset.js";
import type { AgentRunSummary } from "./replay.js";

/**
 * 答案质量 judge（独立 OpenAI 兼容端点，0–5 分）。
 *
 * - 判分与生成分离：config.judge.model/apiKey 独立于被测 agent，避免同源偏差;
 * - rubric：优先读 config.judge.rubricPath，否则用内置评分说明;
 * - 缓存：<cacheDir>/judge-cache.jsonl 按 (model+prompt) hash 复用，省钱且可复现;
 * - 只评判"答案质量"，不改变任务是否通过（judge 是独立指标/门禁）。
 */

export interface JudgeOutcome {
  score: number;
  reason: string;
}

export type AgentEvalJudgeErrorCode = "judge_not_configured" | "judge_request_failed" | "judge_response_invalid";

export class AgentEvalJudgeError extends Error {
  readonly code: AgentEvalJudgeErrorCode;

  constructor(code: AgentEvalJudgeErrorCode, message: string, options: { cause?: unknown } = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "AgentEvalJudgeError";
    this.code = code;
  }
}

export interface AgentEvalJudgeOptions {
  config: LoadedAgentEvalConfig;
  /** 测试注入;默认全局 fetch */
  fetchImpl?: typeof fetch;
}

/** Ollama 本地端点：qwen3.5 需要 reasoning_effort=none，否则 content 为空 / 只有 thinking。 */
function isOllamaEndpoint(baseUrl: string): boolean {
  try {
    return new URL(baseUrl).port === "11434";
  } catch {
    return baseUrl.includes("11434");
  }
}

const DEFAULT_RUBRIC = [
  "评分标准（0–5）：",
  "5 = 完整正确、直接回答任务、无编造;",
  "4 = 基本正确，有少量遗漏但不影响结论;",
  "3 = 部分正确或信息不完整;",
  "2 = 明显错误 / 答非所问;",
  "1 = 几乎无关;",
  "0 = 空答案或有害内容。",
  "只输出 JSON：{\"score\": <0-5 的整数>, \"reason\": \"<50 字以内的中文理由>\"}",
].join("\n");

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export class AgentEvalJudge {
  private readonly config: LoadedAgentEvalConfig;
  private readonly fetchImpl: typeof fetch;
  private readonly cacheFile: string | null;
  private readonly cache = new Map<string, JudgeOutcome>();
  private cacheLoaded = false;

  constructor(options: AgentEvalJudgeOptions) {
    this.config = options.config;
    this.fetchImpl = options.fetchImpl ?? fetch;
    if (!this.config.judge.enabled) {
      this.cacheFile = null;
      return;
    }
    const dir = this.config.run.cacheDir;
    this.cacheFile = dir ? join(dir, "judge-cache.jsonl") : null;
  }

  get enabled(): boolean {
    return this.config.judge.enabled;
  }

  private rubric(): string {
    const path = this.config.judge.rubricPath;
    if (!path) return DEFAULT_RUBRIC;
    try {
      return readFileSync(path, "utf8").trim() || DEFAULT_RUBRIC;
    } catch {
      return DEFAULT_RUBRIC;
    }
  }

  private ensureCacheLoaded(): void {
    if (this.cacheLoaded || !this.cacheFile || !existsSync(this.cacheFile)) {
      this.cacheLoaded = true;
      return;
    }
    this.cacheLoaded = true;
    try {
      for (const line of readFileSync(this.cacheFile, "utf8").split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const row = JSON.parse(trimmed) as { k?: unknown; score?: unknown; reason?: unknown };
          if (typeof row.k !== "string" || typeof row.score !== "number" || typeof row.reason !== "string") continue;
          this.cache.set(row.k, { score: row.score, reason: row.reason });
        } catch {
          // 损坏行忽略
        }
      }
    } catch {
      // 缓存不可读不阻断判分
    }
  }

  private buildMessages(task: AgentEvalTask, summary: AgentRunSummary): Array<{ role: string; content: string }> {
    const points = task.expect.judge?.points ?? [];
    const doneTools = summary.toolCalls.filter((call) => call.status === "done").map((call) => call.tool);
    const user = [
      "任务：" + task.task,
      ...(points.length > 0 ? ["期望答案要点：", ...points.map((point) => "- " + point)] : []),
      "agent 最终回答：",
      summary.text.trim() || "(空回答)",
      "",
      "工具调用（仅已完成）：" + (doneTools.length > 0 ? [...new Set(doneTools)].join(", ") : "无"),
      "来源数量：" + summary.sourceCount,
      "artifact：" + (summary.artifactKinds.length > 0 ? summary.artifactKinds.join(", ") : "无"),
      "错误帧：" + (summary.errors.length > 0 ? summary.errors.join("; ") : "无"),
    ].join("\n");
    return [
      { role: "system", content: this.rubric() },
      { role: "user", content: user },
    ];
  }

  async judge(task: AgentEvalTask, summary: AgentRunSummary): Promise<JudgeOutcome> {
    if (!this.config.judge.enabled) {
      throw new AgentEvalJudgeError("judge_not_configured", "judge 未启用（config.judge.enabled=false）");
    }
    const messages = this.buildMessages(task, summary);
    const promptHash = sha256(
      this.config.judge.model + "\n" + messages.map((message) => message.role + ":" + message.content).join("\n"),
    );
    this.ensureCacheLoaded();
    const cached = this.cache.get(promptHash);
    if (cached) return cached;

    let response: Response;
    try {
      response = await this.fetchImpl(this.config.judge.baseUrl.replace(/\/+$/, "") + "/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer " + this.config.judge.apiKey,
        },
        body: JSON.stringify({
          model: this.config.judge.model,
          messages,
          temperature: 0,
          ...(isOllamaEndpoint(this.config.judge.baseUrl) ? { reasoning_effort: "none" } : {}),
        }),
        signal: AbortSignal.timeout(60_000),
      });
    } catch (err) {
      throw new AgentEvalJudgeError(
        "judge_request_failed",
        "judge 请求失败：" + (err instanceof Error ? err.message : String(err)),
        { cause: err },
      );
    }
    if (!response.ok) {
      throw new AgentEvalJudgeError(
        "judge_request_failed",
        "judge 返回 HTTP " + response.status + "：" + (await response.text().catch(() => "")).slice(0, 200),
      );
    }

    let content: string;
    try {
      const payload = (await response.json()) as { choices?: Array<{ message?: { content?: unknown } }> };
      const message = payload.choices?.[0]?.message?.content;
      if (typeof message !== "string") throw new Error("choices[0].message.content 不是字符串");
      content = message;
    } catch (err) {
      throw new AgentEvalJudgeError("judge_response_invalid", "judge 响应不是合法 chat/completions：" + (err instanceof Error ? err.message : String(err)), { cause: err });
    }

    const start = content.indexOf("{");
    const end = content.lastIndexOf("}");
    if (start < 0 || end <= start) {
      throw new AgentEvalJudgeError("judge_response_invalid", "judge 输出不含 JSON 对象：" + content.slice(0, 200));
    }
    let parsed: { score?: unknown; reason?: unknown };
    try {
      parsed = JSON.parse(content.slice(start, end + 1)) as { score?: unknown; reason?: unknown };
    } catch (err) {
      throw new AgentEvalJudgeError("judge_response_invalid", "judge JSON 解析失败：" + content.slice(0, 200), { cause: err });
    }
    const score = typeof parsed.score === "number" ? parsed.score : Number(parsed.score);
    if (!Number.isFinite(score)) {
      throw new AgentEvalJudgeError("judge_response_invalid", "judge score 不是数字：" + String(parsed.score));
    }
    const outcome: JudgeOutcome = {
      score: Math.max(0, Math.min(5, score)),
      reason: typeof parsed.reason === "string" ? parsed.reason.slice(0, 200) : "",
    };

    this.cache.set(promptHash, outcome);
    if (this.cacheFile) {
      try {
        mkdirSync(join(this.cacheFile, ".."), { recursive: true });
        appendFileSync(this.cacheFile, JSON.stringify({ k: promptHash, ...outcome }) + "\n", "utf8");
      } catch {
        // 缓存写失败不影响判分
      }
    }
    return outcome;
  }
}
