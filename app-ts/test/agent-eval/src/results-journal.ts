import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import type { AgentEvalRunMode, LoadedAgentEvalConfig } from "./config.js";
import type { TaskRunResult } from "./metrics.js";

/**
 * Agent 评测结果日志（断点续跑）：
 * - 每个任务完成即 append 到 reports/agent-eval-results.jsonl；
 * - reports/agent-eval-results.meta.json 记录配置指纹；
 * - 重启时指纹一致则跳过已完成任务，只跑未完成/基础设施失败的；
 * - 配置变化时旧日志归档为 .stale-*，避免混用不同口径的结果；
 * - 运行结束按任务顺序原子重写，供报告稳定读取。
 */

export const RESULTS_JOURNAL_NAME = "agent-eval-results.jsonl";
export const RESULTS_META_NAME = "agent-eval-results.meta.json";

export interface AgentResultsMeta {
  schemaVersion: 1;
  mode: AgentEvalRunMode;
  fingerprint: string;
  createdAt: string;
  description: Record<string, unknown>;
}

export interface AgentResultsResumeState {
  path: string;
  metaPath: string;
  results: TaskRunResult[];
  archivedPath: string | null;
  fresh: boolean;
  corruptLines: number;
  retriedFatal: number;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function pathStat(path: string): { path: string; size?: number; mtimeMs?: number } {
  try {
    const stat = statSync(path);
    return { path, size: stat.size, mtimeMs: stat.mtimeMs };
  } catch {
    return { path };
  }
}

export function agentResultsJournalPath(config: LoadedAgentEvalConfig): string {
  return join(config.report.dir, RESULTS_JOURNAL_NAME);
}

export function agentResultsMetaPath(config: LoadedAgentEvalConfig): string {
  return join(config.report.dir, RESULTS_META_NAME);
}

/** 结果日志指纹：数据集/agent/指标/judge/live/mode 任一变化都不可复用。 */
export function buildAgentResultsFingerprint(
  config: LoadedAgentEvalConfig,
  mode: AgentEvalRunMode,
): { fingerprint: string; description: Record<string, unknown> } {
  const description: Record<string, unknown> = {
    schemaVersion: 1,
    mode,
    dataset: pathStat(config.dataset.path),
    // live 模式下录制目录会随任务增加而变化，不能作为指纹；replay 才依赖录制内容
    ...(mode === "replay" && config.dataset.replayDir
      ? { replayDir: pathStat(config.dataset.replayDir) }
      : {}),
    agent: {
      name: config.agent.name,
      model: config.agent.model,
      allowTools: config.agent.allowTools,
      denyTools: config.agent.denyTools,
      maxSteps: config.agent.maxSteps,
      timeoutMs: config.agent.timeoutMs,
    },
    metrics: config.metrics,
    judge: {
      enabled: config.judge.enabled,
      model: config.judge.model,
      baseUrl: config.judge.baseUrl,
      minScore: config.judge.minScore,
      maxCases: config.judge.maxCases,
    },
    live: {
      baseUrl: config.live.baseUrl,
      path: config.live.path,
      uid: config.live.uid,
    },
  };
  return { fingerprint: sha256(JSON.stringify(description)), description };
}

function writeMeta(config: LoadedAgentEvalConfig, mode: AgentEvalRunMode, meta: AgentResultsMeta): string {
  const path = agentResultsMetaPath(config);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = path + ".tmp-" + process.pid;
  writeFileSync(tmp, JSON.stringify(meta, null, 2) + "\n", "utf8");
  renameSync(tmp, path);
  return path;
}

function readMeta(config: LoadedAgentEvalConfig): AgentResultsMeta | null {
  try {
    const parsed = JSON.parse(readFileSync(agentResultsMetaPath(config), "utf8")) as AgentResultsMeta;
    if (parsed.schemaVersion !== 1 || typeof parsed.fingerprint !== "string") return null;
    return parsed;
  } catch {
    return null;
  }
}

function writeAtomic(path: string, body: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = path + ".tmp-" + process.pid + "-" + Date.now();
  writeFileSync(tmp, body, "utf8");
  renameSync(tmp, path);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isTaskRunResult(value: unknown): value is TaskRunResult {
  if (!isRecord(value)) return false;
  const tokens = value.tokens;
  return (
    typeof value.taskId === "string" &&
    value.taskId.length > 0 &&
    typeof value.agent === "string" &&
    Array.isArray(value.tags) &&
    typeof value.passed === "boolean" &&
    Array.isArray(value.checks) &&
    typeof value.toolSelectionScore === "number" &&
    typeof value.steps === "number" &&
    typeof value.toolCalls === "number" &&
    typeof value.toolCallsStarted === "number" &&
    typeof value.unfinishedToolCalls === "number" &&
    typeof value.runErrorCount === "number" &&
    isRecord(tokens) &&
    typeof tokens.totalTokens === "number" &&
    typeof value.durationMs === "number"
  );
}

function archiveJournal(config: LoadedAgentEvalConfig): string | null {
  const path = agentResultsJournalPath(config);
  rmSync(agentResultsMetaPath(config), { force: true });
  if (!existsSync(path)) return null;
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const archived = path + ".stale-" + stamp;
  renameSync(path, archived);
  return archived;
}

function freshState(config: LoadedAgentEvalConfig, mode: AgentEvalRunMode, archivedPath: string | null): AgentResultsResumeState {
  const { fingerprint, description } = buildAgentResultsFingerprint(config, mode);
  writeMeta(config, mode, {
    schemaVersion: 1,
    mode,
    fingerprint,
    createdAt: new Date().toISOString(),
    description,
  });
  return {
    path: agentResultsJournalPath(config),
    metaPath: agentResultsMetaPath(config),
    results: [],
    archivedPath,
    fresh: true,
    corruptLines: 0,
    retriedFatal: 0,
  };
}

/** 基础设施失败（run/timeout）不参与复用，下次重跑；断言失败是有效结果，保留。 */
function isFatalResult(result: TaskRunResult): boolean {
  return result.failureCategory === "run" || result.failureCategory === "timeout";
}

export function prepareAgentResultsJournal(
  config: LoadedAgentEvalConfig,
  mode: AgentEvalRunMode,
  options: { force?: boolean } = {},
): AgentResultsResumeState {
  const path = agentResultsJournalPath(config);
  if (!existsSync(path)) return freshState(config, mode, null);
  if (options.force) return freshState(config, mode, archiveJournal(config));

  const meta = readMeta(config);
  const { fingerprint } = buildAgentResultsFingerprint(config, mode);
  if (meta === null || meta.fingerprint !== fingerprint) {
    return freshState(config, mode, archiveJournal(config));
  }

  const byId = new Map<string, TaskRunResult>();
  let corruptLines = 0;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (!isTaskRunResult(parsed)) {
        corruptLines += 1;
        continue;
      }
      byId.set(parsed.taskId, parsed);
    } catch {
      corruptLines += 1;
    }
  }
  const all = [...byId.values()];
  const results = all.filter((result) => !isFatalResult(result));
  const retriedFatal = all.length - results.length;
  if (corruptLines > 0 || retriedFatal > 0) {
    writeAtomic(path, results.map((result) => JSON.stringify(result)).join("\n") + (results.length > 0 ? "\n" : ""));
  }
  return {
    path,
    metaPath: agentResultsMetaPath(config),
    results,
    archivedPath: null,
    fresh: false,
    corruptLines,
    retriedFatal,
  };
}

/** 任务完成即追加一行（崩溃只丢当前任务）。 */
export function appendAgentResult(config: LoadedAgentEvalConfig, result: TaskRunResult): string {
  const path = agentResultsJournalPath(config);
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, JSON.stringify(result) + "\n", "utf8");
  return path;
}

/** 运行结束按任务顺序原子重写；meta 不存在时补写（测试/直接调用场景）。 */
export function finalizeAgentResultsJournal(
  config: LoadedAgentEvalConfig,
  mode: AgentEvalRunMode,
  results: TaskRunResult[],
): string {
  const path = agentResultsJournalPath(config);
  writeAtomic(path, results.map((result) => JSON.stringify(result)).join("\n") + (results.length > 0 ? "\n" : ""));
  if (!existsSync(agentResultsMetaPath(config))) {
    const { fingerprint, description } = buildAgentResultsFingerprint(config, mode);
    writeMeta(config, mode, {
      schemaVersion: 1,
      mode,
      fingerprint,
      createdAt: new Date().toISOString(),
      description,
    });
  }
  return path;
}
