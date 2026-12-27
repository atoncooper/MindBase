import { z } from "zod";
import { defineTool } from "../base.js";
import type { AgentLifecycleManager } from "../../agent/lifecycle.js";
import type { SearchScope } from "../../context/types.js";
import { excerptWithTail } from "../../context/bounded-text.js";

/**
 * delegate_to_agent: delegates to sub-agents within the main agent session (mirrors Python tools/harness/delegate.py).
 * Goes through lifecycle.invokeReentrant (does not take the session lock, avoiding re-entrant deadlock); the result collapses into text back to the LLM,
 * and the sub-agent's sources are merged via ctx.collector into the main session's SSE sources frame.
 * The list of delegatable agents is declared in the description (mirrors Python's agent description injection).
 */
export function createDelegateTool(lifecycle: AgentLifecycleManager, delegates: { name: string; description: string }[]) {
  const roster = delegates.map((d) => `- ${d.name}: ${d.description}`).join("\n");
  return defineTool({
    name: "delegate_to_agent",
    description:
      "把任务委托给专职子 agent 处理，返回其最终回答。可用子 agent：\n" +
      roster +
      "\n仅当任务明确属于上述子 agent 的职责时调用。",
    inputSchema: z.object({
      agent: z.string().min(1).describe("目标子 agent 名"),
      message: z.string().min(1).describe("传给子 agent 的完整任务描述/问题"),
    }),
    async execute(args, ctx, signal) {
      if (!lifecycle.has(args.agent)) {
        return `委托失败：子 agent "${args.agent}" 不存在。可用：${delegates.map((d) => d.name).join(", ")}`;
      }
      // short-circuit (mirrors Python delegate_failures): after 2 failures of the same
      // sub-agent within one turn, refuse further delegation to stop token burn loops
      let failures = delegateFailures.get(ctx.collector);
      if (!failures) {
        failures = new Map<string, number>();
        delegateFailures.set(ctx.collector, failures);
      }
      if ((failures.get(args.agent) ?? 0) >= 2) {
        return `子 agent "${args.agent}" 本轮已连续失败 2 次，已停止委托。请基于已有信息直接回答，或告知用户该功能暂不可用。`;
      }
      // cancellation must reach the sub-agent's streamText, otherwise a
      // disconnected turn keeps burning tokens inside the delegation
      const cancelSignal = signal ?? ctx.signal;
      const result = await lifecycle.invokeReentrant(args.agent, ctx.chatSessionId ?? "anonymous", {
        query: args.message,
        uid: ctx.uid,
        chatSessionId: ctx.chatSessionId,
        ...(ctx.academicProjectId ? { academicProjectId: ctx.academicProjectId } : {}),
        scope: delegateScopeFor(ctx.scope),
        ...(ctx.suppressDerivedContext ? { suppressDerivedContext: true } : {}),
        ...(ctx.historyVersion !== undefined ? { historyVersion: ctx.historyVersion } : {}),
        history: [],
        ...(ctx.model ? { model: ctx.model } : {}),
        ...(cancelSignal ? { signal: cancelSignal } : {}),
      });
      if (result.failed) {
        failures.set(args.agent, (failures.get(args.agent) ?? 0) + 1);
      } else {
        failures.delete(args.agent);
      }
      // 子 agent 的 sources 汇入主会话（委托失败时打标，供上层短路计数扩展）
      if (result.sources.length > 0) {
        ctx.collector.pushSources(result.sources);
      }
      // Preserve the sub-agent's non-text outputs: UI cards, billing usage, its
      // last plan snapshot (only when the main turn has none yet) and structured
      // interactions. Dropping these used to silently under-count tokens and hide
      // every artifact produced behind a delegation.
      if (result.artifacts.length > 0) ctx.collector.pushArtifacts(result.artifacts);
      if (result.usage) ctx.collector.addDelegatedUsage(result.usage);
      if (result.plan && !ctx.collector.plan) ctx.collector.setPlan(result.plan);
      for (const interaction of result.interactions) ctx.collector.pushInteraction(interaction);
      const prefix = result.failed ? "[委托失败] " : "";
      return `${prefix}${truncate(result.content)}`;
    },
  });
}

/** per-turn failure ledger; the ResultCollector identifies the turn */
const delegateFailures = new WeakMap<object, Map<string, number>>();

/**
 * Pollution control on the return path: a sub-agent's long artifact (full note text,
 * full code listing) must not flood the main agent's context — it flows back truncated;
 * durable output is persisted by the sub-agent itself (notes/quiz artifacts).
 */
const MAX_DELEGATE_RETURN = 6000;

function truncate(content: string): string {
  if (content.length <= MAX_DELEGATE_RETURN) return content;
  return excerptWithTail(content, MAX_DELEGATE_RETURN) + "\n（以上为部分结果；如需完整内容，请检查子任务是否提供了可读取的产物。）";
}

/**
 * Sub-agents INHERIT the main turn's cloud-file scope (uploadUuids). Identity is
 * inherited separately via ctx.uid, so a delegated vector_search still runs inside
 * the caller's own uid scope; narrowing to the attached files is preserved.
 */
function delegateScopeFor(scope: SearchScope): SearchScope {
  return {
    ...(scope.uploadUuids && scope.uploadUuids.length > 0 ? { uploadUuids: [...scope.uploadUuids] } : {}),
  };
}
