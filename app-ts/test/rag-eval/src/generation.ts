import { config } from "../../../src/config/index.js";
import type { LoadedRagEvalConfig } from "./config.js";
import type { Document } from "../../../src/rag/types.js";

/**
 * 可选生成评测：用检索到的上下文调用 OpenAI 兼容 chat/completions 生成答案。
 * 默认关闭（generation.enabled=false）；离线指标在 recordings 里读取 answer 计算。
 */

export interface EvalGenerator {
  /** 生成答案；contextChars 为实际拼进 prompt 的上下文字符数。 */
  generate(input: { query: string; documents: Document[]; answerable: boolean }): Promise<{
    answer: string;
    contextChars: number;
    promptTokens?: number;
    completionTokens?: number;
  }>;
}

/** 拒答判断（生成指标用；启发式，必要时可换成 LLM judge）。 */
const REFUSAL_PATTERNS = [
  "无法回答",
  "无法提供",
  "无法确定",
  "不知道",
  "没有相关信息",
  "资料中没有",
  "资料未提及",
  "未提及",
  "没有提到",
  "未能找到",
  "无法找到",
  "不能确定",
  "缺乏相关信息",
  "抱歉",
];

export function isRefusalAnswer(answer: string): boolean {
  const text = answer.trim();
  if (text.length === 0) return true;
  return REFUSAL_PATTERNS.some((pattern) => text.includes(pattern));
}

/** 去掉模型可能输出的思考块（... / ...），只保留最终答案。 */
function stripThinking(text: string): string {
  return text
    .replace(/[\s\S]*?<\/think>/gi, "")
    .replace(/<\/?think>/gi, "")
    .replace(/\s*[\s\S]*?<\/redacted_reasoning>/gi, "")
    .trim();
}

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "");
}

/** Ollama 的 OpenAI 兼容端点：qwen3.5 默认 thinking，需显式 reasoning_effort=none 才返回最终答案。 */
function isOllamaEndpoint(baseUrl: string): boolean {
  try {
    return new URL(baseUrl).port === "11434";
  } catch {
    return baseUrl.includes("11434");
  }
}

function buildContext(documents: readonly Document[], maxContextChars: number): string {
  const parts: string[] = [];
  let used = 0;
  for (const doc of documents) {
    const text = doc.text.trim();
    if (text.length === 0) continue;
    const remaining = maxContextChars - used;
    if (remaining <= 0) break;
    const slice = text.slice(0, remaining);
    parts.push("[" + (parts.length + 1) + "] " + slice);
    used += slice.length;
  }
  return parts.join("\n\n");
}

export function createEvalGenerator(generationConfig: LoadedRagEvalConfig["generation"]): EvalGenerator {
  const baseUrl = normalizeBaseUrl(generationConfig.baseUrl ?? config.aiGateway.baseUrl);
  const apiKey = generationConfig.apiKey ?? config.aiGateway.apiKey;
  return {
    async generate({ query, documents, answerable }) {
      const context = buildContext(documents, generationConfig.maxContextChars);
      if (context.length === 0) {
        return { answer: "资料中没有相关信息，无法回答。", contextChars: 0 };
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), generationConfig.timeoutMs);
      try {
        const response = await fetch(baseUrl + "/chat/completions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(apiKey.length > 0 ? { Authorization: "Bearer " + apiKey } : {}),
          },
          body: JSON.stringify({
            model: generationConfig.model,
            temperature: generationConfig.temperature,
            max_tokens: generationConfig.maxTokens,
            // qwen3.5 在 Ollama 上默认开启 thinking；不关会导致 content 为空/被 thinking 占满
            ...(isOllamaEndpoint(baseUrl) ? { reasoning_effort: "none" } : {}),
            messages: [
              {
                role: "system",
                content:
                  "你是严谨的知识助手。只根据用户提供的资料回答；资料不足或与问题无关时，" +
                  "直接回答“资料中没有相关信息，无法回答。”。不要编造，不要输出思考过程，只给最终答案。",
              },
              {
                role: "user",
                content:
                  "资料：\n" + context + "\n\n问题：" + query +
                  (answerable ? "" : "\n\n（注意：如果资料无法回答该问题，请明确拒答。）"),
              },
            ],
          }),
          signal: controller.signal,
        });
        if (!response.ok) {
          throw new Error("生成失败：HTTP " + response.status + " " + (await response.text()).slice(0, 200));
        }
        const payload = (await response.json()) as {
          choices?: Array<{ message?: { content?: string } }>;
          usage?: { prompt_tokens?: number; completion_tokens?: number };
        };
        const answer = stripThinking(payload.choices?.[0]?.message?.content ?? "");
        if (answer.length === 0) throw new Error("生成失败：返回空答案");
        return {
          answer,
          contextChars: context.length,
          ...(payload.usage?.prompt_tokens !== undefined ? { promptTokens: payload.usage.prompt_tokens } : {}),
          ...(payload.usage?.completion_tokens !== undefined
            ? { completionTokens: payload.usage.completion_tokens }
            : {}),
        };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
