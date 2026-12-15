import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { LoadedAgentEvalConfig } from "./config.js";
import type { SseFrame } from "../../../src/transport/sse.js";

/**
 * Replay 录制格式 + I/O + 摘要。
 *
 * 文件：<replayDir>/<caseId>.jsonl，一行一个 agent SSE 帧（SseFrame 的 JSON 形式）。
 * 录制来自一次 live 运行（recordAgentRun 消费 agent 的异步帧流）；replay 模式
 * 不调模型、直接读回放帧做确定性断言（零 token 成本）。
 *
 * summarizeAgentRecording 把帧流压成断言可用的摘要（文本/工具调用/artifacts/
 * sources/交互/错误/步数/usage），规则求值只依赖这个摘要。
 */

const RECORDED_FRAME_TYPES = [
  "turn",
  "route",
  "chunk",
  "reasoning",
  "step",
  "sources",
  "artifact",
  "interact",
  "delegate",
  "plan",
  "queue",
  "reset",
  "retry",
  "usage",
  "error",
  "done",
] as const;
const FRAME_TYPE_SET = new Set<string>(RECORDED_FRAME_TYPES);

const recordedFrameSchema = z
  .object({ type: z.string().min(1, "frame.type 不能为空") })
  .passthrough()
  .superRefine((frame, ctx) => {
    if (!FRAME_TYPE_SET.has(frame.type)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["type"],
        message: "未知 frame 类型：" + frame.type,
      });
    }
  });

export type AgentEvalReplayErrorCode =
  | "replay_unconfigured"
  | "invalid_case_id"
  | "replay_not_found"
  | "replay_read_failed"
  | "replay_parse_failed"
  | "replay_invalid";

/** 录制目录缺失/文件损坏/非法 caseId 等。 */
export class AgentEvalReplayError extends Error {
  readonly code: AgentEvalReplayErrorCode;
  readonly path?: string;

  constructor(code: AgentEvalReplayErrorCode, message: string, options: { path?: string; cause?: unknown } = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "AgentEvalReplayError";
    this.code = code;
    this.path = options.path;
  }
}

/** 一次运行的摘要（规则断言的输入）。 */
export interface AgentRunToolCall {
  tool: string;
  status: "start" | "done";
  query?: string;
  durationMs?: number;
}

export interface AgentRunSummary {
  /** 最终正文（chunk 帧拼接） */
  text: string;
  /** 思考内容（reasoning 帧拼接） */
  reasoning: string;
  toolCalls: AgentRunToolCall[];
  artifactKinds: string[];
  sourceCount: number;
  interactionKinds: string[];
  errors: string[];
  /** 最大 step 序号；0 = 没有 step 帧 */
  maxStep: number;
  hasDone: boolean;
  usage: { inputTokens: number; outputTokens: number; totalTokens: number };
}

const CASE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** 校验 caseId（同时防路径穿越）。 */
export function assertCaseId(caseId: string): string {
  if (!CASE_ID_PATTERN.test(caseId)) {
    throw new AgentEvalReplayError("invalid_case_id", "非法 case id（只允许字母/数字/._-）：" + caseId);
  }
  return caseId;
}

/** 某任务的回放文件绝对路径。 */
export function recordingPath(config: LoadedAgentEvalConfig, caseId: string): string {
  const dir = config.dataset.replayDir;
  if (!dir) {
    throw new AgentEvalReplayError(
      "replay_unconfigured",
      "dataset.replayDir 未配置：回放读取与录制需要它（run.mode=live 时也建议保留）",
    );
  }
  return join(dir, assertCaseId(caseId) + ".jsonl");
}

/** 写入一个任务的完整录制（覆盖）。 */
export function writeAgentRecording(
  config: LoadedAgentEvalConfig,
  caseId: string,
  frames: readonly SseFrame[],
): string {
  const path = recordingPath(config, caseId);
  mkdirSync(dirname(path), { recursive: true });
  const body = frames.map((frame) => JSON.stringify(frame)).join("\n") + (frames.length > 0 ? "\n" : "");
  // 原子写：先写 tmp 再 rename，避免进程中断留下半截录制
  const tmp = path + ".tmp-" + process.pid + "-" + Date.now();
  writeFileSync(tmp, body, "utf8");
  renameSync(tmp, path);
  return path;
}

/** 消费 agent 的异步帧流并落盘（供 live 执行器 / 录制脚本调用）。 */
export async function recordAgentRun(
  config: LoadedAgentEvalConfig,
  caseId: string,
  frames: AsyncIterable<SseFrame>,
): Promise<{ path: string; frames: number }> {
  const path = recordingPath(config, caseId);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "", "utf8"); // 先清空，失败时留下可识别的半成品
  let count = 0;
  for await (const frame of frames) {
    appendFileSync(path, JSON.stringify(frame) + "\n", "utf8");
    count += 1;
  }
  return { path, frames: count };
}

/** 读取并校验一个任务的回放。 */
export function readAgentRecording(config: LoadedAgentEvalConfig, caseId: string): SseFrame[] {
  const path = recordingPath(config, caseId);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    const errno = (err as NodeJS.ErrnoException).code;
    if (errno === "ENOENT" || errno === "ENOTDIR") {
      throw new AgentEvalReplayError("replay_not_found", "找不到回放文件：" + path, { path, cause: err });
    }
    throw new AgentEvalReplayError(
      "replay_read_failed",
      "读取回放文件失败：" + path + "（" + (err instanceof Error ? err.message : String(err)) + "）",
      { path, cause: err },
    );
  }

  const frames: SseFrame[] = [];
  const lines = text.split("\n");
  lines.forEach((line, index) => {
    const trimmed = line.trim();
    if (trimmed.length === 0) return;
    let raw: unknown;
    try {
      raw = JSON.parse(trimmed);
    } catch (err) {
      throw new AgentEvalReplayError(
        "replay_parse_failed",
        "第 " + (index + 1) + " 行 JSON 解析失败：" + path,
        { path, cause: err },
      );
    }
    const parsed = recordedFrameSchema.safeParse(raw);
    if (!parsed.success) {
      const issues = parsed.error.issues
        .map((issue) => (issue.path.length > 0 ? issue.path.join(".") : "(root)") + ": " + issue.message)
        .join("; ");
      throw new AgentEvalReplayError("replay_invalid", "第 " + (index + 1) + " 行帧校验失败：" + path + "（" + issues + "）", {
        path,
      });
    }
    frames.push(parsed.data as unknown as SseFrame);
  });
  return frames;
}

/** 把录制帧压成断言摘要（纯函数；规则求值只依赖它）。 */
export function summarizeAgentRecording(frames: readonly SseFrame[]): AgentRunSummary {
  const summary: AgentRunSummary = {
    text: "",
    reasoning: "",
    toolCalls: [],
    artifactKinds: [],
    sourceCount: 0,
    interactionKinds: [],
    errors: [],
    maxStep: 0,
    hasDone: false,
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
  };

  for (const frame of frames) {
    switch (frame.type) {
      case "chunk":
        summary.text += frame.content;
        break;
      case "reasoning":
        summary.reasoning += frame.content;
        break;
      case "step":
        summary.toolCalls.push({
          tool: frame.step.action,
          status: frame.step.status,
          ...(frame.step.query !== undefined ? { query: frame.step.query } : {}),
          ...(frame.step.durationMs !== undefined ? { durationMs: frame.step.durationMs } : {}),
        });
        summary.maxStep = Math.max(summary.maxStep, frame.step.step);
        break;
      case "artifact":
        for (const artifact of frame.artifacts) summary.artifactKinds.push(artifact.kind);
        break;
      case "sources":
        summary.sourceCount += frame.sources.length;
        break;
      case "interact":
        summary.interactionKinds.push(frame.interact.kind);
        break;
      case "error":
        summary.errors.push(frame.message);
        break;
      case "usage":
        summary.usage.inputTokens += frame.usage.inputTokens ?? 0;
        summary.usage.outputTokens += frame.usage.outputTokens ?? 0;
        summary.usage.totalTokens += frame.usage.totalTokens ?? 0;
        break;
      case "done":
        summary.hasDone = true;
        break;
      default:
        break;
    }
  }
  return summary;
}
