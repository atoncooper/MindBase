import type { AgentEvalExpectation } from "./dataset.js";
import type { AgentRunSummary } from "./replay.js";

/**
 * 规则/工具/产物/交互断言求值（纯函数，阶段 3 核心）。
 *
 * 输入：dataset.ts 的 expect + replay.ts 的摘要;输出逐项 CheckResult，
 * 便于报告里直接展示"为什么失败"。不读 I/O、不调模型。
 */

export interface CheckResult {
  /** 检查项名称（tools.mustCall / rule:text_contains:x ...） */
  name: string;
  ok: boolean;
  detail?: string;
}

export interface TaskEvaluation {
  checks: CheckResult[];
  /** 所有检查通过（judge 不在此处;judge 是独立指标/门禁） */
  passed: boolean;
  /** 工具选择得分 0–1（供 toolSelection 指标聚合） */
  toolSelectionScore: number;
}

function doneToolNames(summary: AgentRunSummary): string[] {
  return summary.toolCalls.filter((call) => call.status === "done").map((call) => call.tool);
}

function anyToolNames(summary: AgentRunSummary): string[] {
  return summary.toolCalls.map((call) => call.tool);
}

function uniq(values: string[]): string[] {
  return [...new Set(values)];
}

/** 工具期望：mustCall（done 才算）、mustNotCall（任何帧）、allow（任何帧）。 */
export function evaluateTools(
  tools: NonNullable<AgentEvalExpectation["tools"]>,
  summary: AgentRunSummary,
): CheckResult[] {
  const checks: CheckResult[] = [];
  const done = uniq(doneToolNames(summary));
  const any = uniq(anyToolNames(summary));

  const mustCall = tools.mustCall ?? [];
  const missing = mustCall.filter((tool) => !done.includes(tool));
  checks.push({
    name: "tools.mustCall",
    ok: missing.length === 0,
    ...(missing.length > 0 ? { detail: "缺少已完成的工具调用：" + missing.join(", ") } : {}),
  });

  const forbidden = tools.mustNotCall ?? [];
  const violated = forbidden.filter((tool) => any.includes(tool));
  checks.push({
    name: "tools.mustNotCall",
    ok: violated.length === 0,
    ...(violated.length > 0 ? { detail: "调用了禁止的工具：" + violated.join(", ") } : {}),
  });

  const allow = tools.allow ?? [];
  const outside = allow.length > 0 ? any.filter((tool) => !allow.includes(tool)) : [];
  checks.push({
    name: "tools.allow",
    ok: outside.length === 0,
    ...(outside.length > 0 ? { detail: "调用了白名单外的工具：" + uniq(outside).join(", ") } : {}),
  });

  return checks;
}

/** 工具选择得分：mustCall 覆盖率 ×（无 mustNotCall/allow 违规 ? 1 : 0）。 */
export function toolSelectionScore(
  tools: NonNullable<AgentEvalExpectation["tools"]> | undefined,
  summary: AgentRunSummary,
): number {
  if (!tools) return 1;
  const done = uniq(doneToolNames(summary));
  const any = uniq(anyToolNames(summary));
  const mustCall = tools.mustCall ?? [];
  const missing = mustCall.filter((tool) => !done.includes(tool));

  const violated =
    (tools.mustNotCall ?? []).some((tool) => any.includes(tool)) ||
    ((tools.allow?.length ?? 0) > 0 && any.some((tool) => !(tools.allow ?? []).includes(tool)));
  if (violated) return 0;

  if (mustCall.length === 0) return 1;
  return (mustCall.length - missing.length) / mustCall.length;
}

/** artifact 期望：摘要里出现的 kind 覆盖期望集合。 */
export function evaluateArtifacts(
  artifacts: string[] | undefined,
  summary: AgentRunSummary,
): CheckResult[] {
  if (!artifacts || artifacts.length === 0) return [];
  const present = new Set(summary.artifactKinds);
  const missing = artifacts.filter((kind) => !present.has(kind));
  return [
    {
      name: "artifacts",
      ok: missing.length === 0,
      ...(missing.length > 0 ? { detail: "缺少 artifact：" + missing.join(", ") + "（实际：" + [...present].join(", ") + "）" } : {}),
    },
  ];
}

/** 交互期望：interact 帧的 kind 匹配。 */
export function evaluateInteraction(
  interaction: string | undefined,
  summary: AgentRunSummary,
): CheckResult[] {
  if (!interaction) return [];
  const matched = summary.interactionKinds.includes(interaction);
  return [
    {
      name: "interaction",
      ok: matched,
      ...(matched
        ? {}
        : { detail: "期望 " + interaction + " 交互，实际：" + (summary.interactionKinds.join(", ") || "无") }),
    },
  ];
}

/** 单条规则求值（规则合法性已由 dataset.ts 校验;未知规则防御性判失败）。 */
export function evaluateRule(rule: string, summary: AgentRunSummary): CheckResult {
  const name = "rule:" + rule;
  if (rule === "text_non_empty") {
    return { name, ok: summary.text.trim().length > 0, ...(summary.text.trim().length === 0 ? { detail: "正文为空" } : {}) };
  }
  if (rule === "no_error") {
    return { name, ok: summary.errors.length === 0, ...(summary.errors.length > 0 ? { detail: "错误帧：" + summary.errors.join("; ") } : {}) };
  }
  if (rule === "must_cite_sources") {
    return { name, ok: summary.sourceCount > 0, ...(summary.sourceCount === 0 ? { detail: "没有来源（sources 帧为空）" } : {}) };
  }
  if (rule === "has_interaction") {
    return { name, ok: summary.interactionKinds.length > 0, ...(summary.interactionKinds.length === 0 ? { detail: "没有交互帧" } : {}) };
  }
  const colon = rule.indexOf(":");
  const prefix = colon > 0 ? rule.slice(0, colon) : rule;
  const value = colon > 0 ? rule.slice(colon + 1) : "";
  if (prefix === "text_contains") {
    const ok = summary.text.includes(value);
    return { name, ok, ...(ok ? {} : { detail: "正文不包含：" + value }) };
  }
  if (prefix === "text_not_contains") {
    const ok = !summary.text.includes(value);
    return { name, ok, ...(ok ? {} : { detail: "正文不应包含：" + value }) };
  }
  if (prefix === "artifact") {
    const ok = summary.artifactKinds.includes(value);
    return { name, ok, ...(ok ? {} : { detail: "缺少 artifact：" + value }) };
  }
  if (prefix === "min_tool_calls" || prefix === "max_tool_calls") {
    const limit = Number(value);
    const calls = summary.toolCalls.filter((call) => call.status === "done").length;
    const ok = prefix === "min_tool_calls" ? calls >= limit : calls <= limit;
    return { name, ok, ...(ok ? {} : { detail: "已完成工具调用 " + calls + " 次，要求 " + prefix + " " + limit }) };
  }
  if (prefix === "max_steps") {
    const limit = Number(value);
    const ok = summary.maxStep <= limit;
    return { name, ok, ...(ok ? {} : { detail: "步数 " + summary.maxStep + " 超过上限 " + limit }) };
  }
  return { name, ok: false, detail: "未知规则：" + rule };
}

export function evaluateRules(rules: string[] | undefined, summary: AgentRunSummary): CheckResult[] {
  return (rules ?? []).map((rule) => evaluateRule(rule, summary));
}

/** 对一个任务执行完整断言。 */
export function evaluateTask(expect: AgentEvalExpectation, summary: AgentRunSummary): TaskEvaluation {
  const checks: CheckResult[] = [
    ...(expect.tools ? evaluateTools(expect.tools, summary) : []),
    ...evaluateArtifacts(expect.artifacts, summary),
    ...evaluateInteraction(expect.interaction, summary),
    ...evaluateRules(expect.rules, summary),
  ];
  return {
    checks,
    passed: checks.every((check) => check.ok),
    toolSelectionScore: toolSelectionScore(expect.tools, summary),
  };
}
