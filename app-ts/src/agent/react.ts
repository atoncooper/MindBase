import { streamText, generateText, stepCountIs, type ModelMessage, type UserContent, type LanguageModel } from "ai";
import { aiTelemetry } from "../llm/tracing.js";
import { config } from "../config/index.js";
import { maxOutputTokensFor } from "../utils/degrade.js";
import { createGatewayModel } from "../llm/provider.js";
import { ResultCollector, type TokenUsage, type ToolRunContext } from "../context/types.js";
import type { AgentRuntime } from "./runtime.js";
import type { SseFrame } from "../transport/sse.js";
import type { Agent, AgentInvokeInput } from "./types.js";
import { createLogger } from "../logger.js";
import { buildAgentContextSections } from "./context-sections.js";
import { providerReasoningEffort } from "./reasoning-effort.js";
import type { AgentContextRepository } from "../repository/agent-context.js";
import type { ConversationSummary } from "../repository/persistence.js";
import type { ContextCompressionService } from "../services/context-compression.js";
import { excerptWithTail } from "../context/bounded-text.js";
import { summaryBudgetFor } from "../context/conversation.js";

/** Stop condition factory: ends the ReAct loop once the given tool was called (e.g. ask_user). */
export function stopOnToolCall(toolName: string) {
  return ({ steps }: { steps: Array<{ toolCalls?: Array<{ toolName: string }> }> }) =>
    steps.some((s) => (s.toolCalls ?? []).some((c) => c.toolName === toolName));
}

/**
 * ReAct step budget for one agent: the per-agent override wins over the global
 * budget. Writing/import-heavy sub-agents (academic) need more than a Q&A turn,
 * while note/code are deliberately cheap.
 */
export function maxStepsFor(agentName: string): number {
  return config.agent.maxStepsByAgent?.[agentName] ?? config.agent.maxSteps;
}

/** Sum token usage across the main stream and delegated sub-agent runs. */
function sumUsage(parts: TokenUsage[]): TokenUsage | undefined {
  if (parts.length === 0) return undefined;
  return parts.reduce<TokenUsage>(
    (acc, part) => ({
      inputTokens: (acc.inputTokens ?? 0) + (part.inputTokens ?? 0),
      outputTokens: (acc.outputTokens ?? 0) + (part.outputTokens ?? 0),
      totalTokens: (acc.totalTokens ?? 0) + (part.totalTokens ?? 0),
    }),
    {},
  );
}

/**
 * Generic ReAct agent factory: streamText + stopWhen(stepCountIs) drives the loop,
 * fullStream events are translated directly into SSE frames. Shared by all LLM agents (main / memory etc.).
 */
export interface ReactAgentOptions {
  name: string;
  description: string;
  runtime: AgentRuntime;
  /** Tool names available to this agent (mirrors Python runtime.list_tool_defs(names)) */
  toolNames: string[];
  /** Gateway billing label (purpose) */
  purpose: string;
  buildSystemPrompt(input: AgentInvokeInput, model: LanguageModel): Promise<string>;
  /**
   * Persistent per-agent context binding (sub-agents): own distilled exchanges are
   * re-injected on every run and survive across runs (run state done ≠ context gone).
   * main agent omits this — its persistent context is the session message store.
   */
  context ?: AgentContextBinding;
  /** model override (tests inject a mock; production defaults to the gateway model) */
  model ?: LanguageModel;
  /** optional ReAct step override (custom plan agents); defaults to the per-agent config */
  maxSteps ?: number;
  /**
   * Per-run model resolver (e.g. the user's Coding Plan). Awaited once at
   * run start; undefined / a thrown error falls back to the gateway model.
   * An explicit `model` (test injection) wins and skips the resolver entirely.
   */
  resolveModel ?: (input: AgentInvokeInput) => Promise<LanguageModel | undefined>;
  contextWindowTokens?: (modelId: string) => number | undefined;
  /**
   * Retry-judge override (tests / specialised deployments). The default is one
   * low-temperature platform-gateway `generateText` call under a 5s budget that
   * answers continue/abort; a thrown error always defaults to "continue".
   */
  retryJudge ?: (context: RetryJudgeContext) => Promise<RetryVerdict>;
}

/** Wiring for a sub-agent's private context + read access to the shared session summary. */
export interface AgentContextBinding {
  port: AgentContextRepository;
  /** shared context reader: session-level rolling summary only (never raw transcripts of other agents) */
  sharedSummary?: (sessionId: string) => Promise<ConversationSummary | undefined>;
  compression?: ContextCompressionService;
  contextWindowTokens?: (modelId: string) => number | undefined;
}

interface AttemptOutcome {
  hadError: boolean;
  /** the turn-level signal fired (client disconnect / cancellation) — not an error */
  aborted: boolean;
  errorMessage: string;
  retryable: boolean;
  fullText: string;
  usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number };
}

/**
 * Retryable-failure classification (mirrors Python classify_error): connectivity /
 * rate-limit / 5xx / timeout → retry the whole attempt; auth / bad request / context
 * length → fatal, fail the turn immediately.
 */
export function isRetryableError(message: string): boolean {
  if (/status code: 40[134]|invalid api key|unauthorized|forbidden|context length|invalid request/i.test(message)) {
    return false;
  }
  return /timeout|timed out|econn|enotfound|fetch failed|network|socket|\b429\b|rate.?limit|overloaded|status code: 5\d\d|internal server error/i.test(
    message,
  );
}

/** Context-window exhaustion gets its own fallback (history trim + one retry), not the generic fatal path. */
export function isContextLengthError(message: string): boolean {
  return /context length|context window|maximum context|too many tokens|token limit|prompt is too long/i.test(message);
}


/**
 * Provider connection failure classification for the long-horizon retry loop.
 *
 * Only transport-ish failures qualify for the bounded exponential-backoff retry
 * (network / connectivity, timeouts, rate limits, 5xx, dropped sockets). Fatal
 * classes are excluded explicitly even when their wording happens to contain a
 * connectivity word: context-length (handled by the history-trim fallback),
 * auth / bad-request / not-found (retrying cannot help).
 */
export function isProviderConnectionError(message: string): boolean {
  if (!message) return false;
  if (isContextLengthError(message)) return false;
  if (/status code: 40[0134]\b|invalid api key|unauthorized|forbidden|invalid request|not found/i.test(message)) {
    return false;
  }
  return /connect|connection|timeout|timed out|fetch failed|econn|enotfound|eai_again|network|socket|reset by peer|other side closed|premature close|terminated|\b429\b|rate.?limit|overloaded|status code: 5\d\d|internal server error|bad gateway|service unavailable|gateway timeout/i.test(
    message,
  );
}

/** Verdict of the optional retry judge: retry once more, or fail the turn now. */
export type RetryVerdict = "continue" | "abort";

/** Context handed to the retry judge (default: one platform-gateway LLM call). */
export interface RetryJudgeContext {
  agentName: string;
  /** 1-based attempt that already failed */
  attempt: number;
  maxAttempts: number;
  delayMs: number;
  /** last provider error message */
  errorMessage: string;
  /** assistant text already committed to the client from completed steps */
  committedText: string;
  /** completed ReAct steps so far (monotonic across retries) */
  stepIndex: number;
  uid?: string;
  /** turn-level cancellation; aborts the judge immediately */
  signal?: AbortSignal;
}

/** Hard budget for the stability probe: the judge must never stall the turn. */
const RETRY_JUDGE_TIMEOUT_MS = 5_000;

/**
 * Default retry judge: ONE low-temperature platform-gateway call (never the
 * possibly-broken Coding Plan model) decides whether another attempt is
 * worthwhile. The judge is an optimisation, not a gate: any failure (timeout,
 * network, unparsable answer) defaults to "continue" at the caller.
 */
async function defaultRetryJudge(ctx: RetryJudgeContext): Promise<RetryVerdict> {
  const timeout = AbortSignal.timeout(RETRY_JUDGE_TIMEOUT_MS);
  const signal = ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout;
  const result = await generateText({
    model: createGatewayModel("agent_retry_judge", { uid: ctx.uid }),
    system:
      "你是模型调用稳定性判断器。用户的一轮 AI 对话因网络/供应商连接问题中断，系统准备再试一次。" +
      "判断是否值得继续重试。只输出一个词：continue（值得重试）或 abort（建议终止）。",
    prompt:
      `错误信息：${ctx.errorMessage.slice(0, 500)}\n` +
      `已尝试：${ctx.attempt}/${ctx.maxAttempts} 次\n` +
      `已完成步骤：${ctx.stepIndex} 个\n` +
      `已生成正文：${ctx.committedText.length} 字\n` +
      "若是临时网络抖动、超时、限流或 5xx，输出 continue；若同一错误持续出现且服务疑似不可用，输出 abort。",
    // Thinking models spend completion budget on reasoning before the answer;
    // too small a cap would truncate to an empty verdict. The 5s deadline is
    // the real cost bound, and an unparsable answer defaults to "continue".
    maxOutputTokens: 64,
    temperature: 0,
    maxRetries: 0,
    abortSignal: signal,
    ...aiTelemetry("agent.retry_judge"),
  });
  const text = (result.text ?? "").trim().toLowerCase();
  if (/\babort\b|终止|停止|放弃|不要重试|不建议/.test(text)) return "abort";
  return "continue";
}

/** Abortable backoff sleep: resolves immediately when the turn is cancelled. */
function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    timer = setTimeout(finish, ms);
    signal?.addEventListener("abort", finish, { once: true });
  });
}

/** One-line, length-capped error text for retry frames / terminal messages. */
function shortError(message: string, max = 160): string {
  const text = message.replace(/\s+/g, " ").trim();
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** Compact single-line args preview for the step timeline (truncated). */
function compactArgs(args: Record<string, unknown>): string {
  let json: string;
  try {
    json = JSON.stringify(args) ?? "";
  } catch {
    return "[unserializable]";
  }
  return json.length > 120 ? `${json.slice(0, 120)}…` : json;
}

/** Max chars of the tool-result preview on the step done frame (frontend renders ~3 lines). */
const RESULT_PREVIEW_MAX = 400;

/**
 * Flatten a tool result into display text. Local tools return ToolOutput.content
 * (buildSdkTools hands the SDK that string), while MCP-bridged / future tools may
 * return objects — accept the common shapes and fall back to JSON. Large payloads
 * (e.g. base64 blobs) are handled by the caller's length cap, not special-cased.
 */
function resultText(output: unknown): string {
  if (typeof output === "string") return output;
  if (typeof output === "number" || typeof output === "boolean") return String(output);
  if (output && typeof output === "object") {
    const obj = output as Record<string, unknown>;
    for (const key of ["content", "text", "value"] as const) {
      const value = obj[key];
      if (typeof value === "string") return value;
    }
  }
  try {
    return JSON.stringify(output) ?? "";
  } catch {
    return "";
  }
}

/** Trimmed + capped tool-result preview for the step done frame; undefined when empty. */

function compactResult(output: unknown): string | undefined {
  const text = resultText(output).trim();
  if (!text) return undefined;
  return text.length <= RESULT_PREVIEW_MAX ? text : `${text.slice(0, RESULT_PREVIEW_MAX - 1)}…`;
}

export function createReactAgent(opts: ReactAgentOptions): Agent {
  async function* run(input: AgentInvokeInput): AsyncGenerator<SseFrame> {
    const collector = new ResultCollector();
    // Resolve the model exactly once per run (not per retry attempt): a user
    // Coding Plan is a turn-level choice. Explicit test injection wins.
    let resolved = input.model ?? opts.model;
    if (!resolved && opts.resolveModel) {
      try {
        resolved = await opts.resolveModel(input);
      } catch (err) {
        createLogger("AGENT").warn(
          `[AGENT/${opts.name}] resolveModel failed: ${err instanceof Error ? err.message : err} — fallback gateway`,
        );
      }
    }
    const model: LanguageModel = resolved ?? createGatewayModel(opts.purpose, { uid: input.uid });
    const ctx: ToolRunContext = {
      agentName: opts.name,
      uid: input.uid,
      userQuery: input.query,
      chatSessionId: input.chatSessionId,
      ...(input.academicProjectId ? { academicProjectId: input.academicProjectId } : {}),
      ...(input.model ? { model: input.model } : {}),
      scope: input.scope,
      ...(input.suppressDerivedContext ? { suppressDerivedContext: true } : {}),
      ...(input.historyVersion !== undefined ? { historyVersion: input.historyVersion } : {}),
      collector,
      ...(input.signal ? { signal: input.signal } : {}),
    };
    const tools = opts.runtime.buildSdkTools(ctx, opts.toolNames);

    let system = await opts.buildSystemPrompt(input, model);
    const binding = input.chatSessionId ? opts.context : undefined;
    const derivedContextEnabled = !input.suppressDerivedContext;
    let ownEntries: Awaited<ReturnType<AgentContextRepository["recent"]>> = [];

    // Inject own persistent context (recent distilled entries) as raw messages
    if (binding && input.chatSessionId && derivedContextEnabled) {
      try {
        ownEntries = await binding.port.recent(input.chatSessionId, opts.name, config.context.recentKeep);
      } catch (err) {
        createLogger("AGENT").warn(`[AGENT/${opts.name}] own-context read failed: ${err instanceof Error ? err.message : err}`);
      }
    }

    /** multimodal history → ModelMessages (entries may carry images) */
    const toModelHistory = (h: AgentInvokeInput["history"]): ModelMessage[] =>
      h.map((m) => {
        if (m.images?.length) {
          return {
            role: m.role,
            content: [
              { type: "text" as const, text: m.content },
              ...m.images.map((image) => ({ type: "image" as const, image })),
            ],
          } as ModelMessage;
        }
        return { role: m.role, content: m.content } as ModelMessage;
      });
    // multimodal: attach this turn's images to the user message
    const userContent: UserContent = input.images?.length
      ? [
          { type: "text" as const, text: input.query },
          ...input.images.map((image) => ({ type: "image" as const, image })),
        ]
      : input.query;

    const modelId = typeof model === "string" ? model : model.modelId;
    const knownWindow = (opts.contextWindowTokens ?? binding?.contextWindowTokens)?.(modelId);
    const window = knownWindow && Number.isFinite(knownWindow) && knownWindow > 0 ? knownWindow : (config.context.fallbackWindowTokens || 8192);
    const priorText = input.history.map((entry) => entry.content).join("\n") + ownEntries.map((entry) => entry.content).join("\n");
    const imageCount = (input.images?.length ?? 0) + input.history.reduce((sum, entry) => sum + (entry.images?.length ?? 0), 0);
    const inputCost = () => Buffer.byteLength(system + input.query + priorText, "utf8") + imageCount * 1500;

    // Bound private and shared summaries jointly by the selected model window.
    if (binding && input.chatSessionId && derivedContextEnabled) {
      try {
        const [ownSummary, sharedSummary] = await Promise.all([
          binding.port.getSummary(input.chatSessionId, opts.name),
          binding.sharedSummary?.(input.chatSessionId),
        ]);
        const budget = summaryBudgetFor(window, config.context.summaryWindowFraction ?? 0.2, config.context.reservedTokens ?? 4096, inputCost());
        system += buildAgentContextSections(ownSummary, sharedSummary, budget);
      } catch (err) {
        createLogger("AGENT").warn(`[AGENT/${opts.name}] context sections failed: ${err instanceof Error ? err.message : err}`);
      }
    }

    const available = window - Math.max(0, config.context.reservedTokens ?? 4096) - inputCost();
    ctx.summaryCheckpointBudget = { remaining: Math.max(0, Math.min(Math.floor(window * 0.1), available)) };

    // Plan frame dedupe: the plan tool bumps the snapshot version on every
    // successful mutation. A frame is emitted when a step ends and the version
    // differs from the last one already sent (retried attempts replay mutations,
    // so version — not position — is the dedupe key).
    let lastPlanVersion = -1;

    // ---- Run-scoped state that must survive provider-retry attempts ----------
    // Committed ReAct steps (assistant + tool messages): a retried attempt
    // resumes from here instead of replaying the whole turn, so completed tool
    // steps are never executed twice. Text from completed steps is replayed to
    // the client after the retry's reset frame and seed the next attempt's
    // fullText, keeping the user-visible answer continuous across reconnects.
    const checkpointMessages: ModelMessage[] = [];
    let committedText = "";
    let checkpointStepIndex = 0;
    // Step numbering + tool bookkeeping are run-scoped: after a retry the next
    // tool step continues the timeline (step 4, 5, …) instead of colliding with
    // step numbers the frontend already rendered.
    let stepNo = 0;
    /** toolCallId → start timestamp, for the done frame's durationMs */
    const toolStarts = new Map<string, number>();
    // toolCallId -> step number allocated at tool-input-start (AI SDK v5 emits
    // the tool name early, then streams arguments for a long time). Reporting
    // the step start there keeps the idle watchdog from aborting during long
    // code/HTML argument generation, which used to look like a stalled stream.
    const toolStepNos = new Map<string, number>();
    // delegate_to_agent live tracking → `delegate` frames (frontend shows how
    // many sub-agents are running). Sequential loop keeps this at 0/1 today,
    // but the protocol counts properly if tool calls ever run in parallel.
    let activeDelegates = 0;
    let delegateSeq = 0;
    let lastDelegateAgent = "";
    // -------------------------------------------------------------------------

    // One streaming attempt: consumes fullStream, forwards frames, returns the outcome.
    // Collector state (sources/artifacts/interactions) survives across attempts — tool
    // results from a failed attempt stay valid; only the assistant TEXT is reset.
    // `history` comes in per-attempt so the context-length fallback can trim it.
    async function* runAttempt(history: AgentInvokeInput["history"]): AsyncGenerator<SseFrame, AttemptOutcome> {
      const baseMessages: ModelMessage[] = [
        ...ownEntries.map((e) => ({ role: e.role, content: e.content }) as ModelMessage),
        ...toModelHistory(history),
        { role: "user", content: userContent } as ModelMessage,
      ];
      // Resume point: replayed completed steps ride after the base history. The
      // provider sees its own earlier assistant/tool messages and continues —
      // no tool re-execution (the AI SDK treats them as history, not as calls).
      const messages: ModelMessage[] = [...baseMessages, ...checkpointMessages];
      // The step budget is per RUN, not per attempt: completed steps already
      // consumed part of it, so a retry only gets the remainder.
      const stepLimit = Math.max(1, (opts.maxSteps ?? maxStepsFor(opts.name)) - checkpointStepIndex);
      // AI SDK step response messages are cumulative WITHIN one streamText call;
      // each attempt starts a fresh list, so append only the new slice.
      let pushedResponseMessages = 0;
      const result = streamText({
        model,
        system,
        messages,
        tools,
        // The provider-level retry is disabled: the outer loop owns retries so
        // each one can checkpoint, back off, consult the judge and emit a
        // `retry` frame (AI SDK's built-in retries are silent and unbounded
        // with respect to the turn budget).
        maxRetries: 0,
        temperature: config.llm.temperature,
        ...(input.reasoningEffort !== undefined
          ? {
              providerOptions: {
                "openai-compatible": {
                  reasoningEffort: providerReasoningEffort(input.reasoningEffort),
                },
                higress: {
                  reasoningEffort: providerReasoningEffort(input.reasoningEffort),
                },
              },
            }
          : {}),
        // L1 省流：输出预算封顶（思考 token 计入输出，随之一并截断）
        ...(maxOutputTokensFor(input.uid) > 0 ? { maxOutputTokens: maxOutputTokensFor(input.uid) } : {}),
        // Turn-level cancellation: client disconnect aborts the upstream request
        // instead of letting it run (and bill) to completion.
        ...(input.signal ? { abortSignal: input.signal } : {}),
        ...aiTelemetry(`agent.${opts.name}`),
        // structured interaction ends the turn normally (round-based ask_user)
        stopWhen: [stepCountIs(stepLimit), stopOnToolCall("ask_user")],
        // Step-boundary checkpoint: after every completed ReAct step append its
        // response messages + text to the run-scoped resume state and notify the
        // durable-turn layer. This is what turns a provider disconnect into a
        // resume instead of a full replay.
        onStepFinish: (step) => {
          try {
            if (ctx.summaryCheckpointBudget && typeof step.usage?.inputTokens === "number") {
              const measuredAvailable = window - Math.max(0, config.context.reservedTokens ?? 4096) - step.usage.inputTokens - (step.usage.outputTokens ?? 0);
              ctx.summaryCheckpointBudget.remaining = Math.max(0, Math.min(ctx.summaryCheckpointBudget.remaining, measuredAvailable));
            }
            const responseMessages = (step.response?.messages ?? []) as ModelMessage[];
            // Cumulative within this streamText call → append only the new slice.
            if (responseMessages.length > pushedResponseMessages) {
              checkpointMessages.push(...responseMessages.slice(pushedResponseMessages));
              pushedResponseMessages = responseMessages.length;
            }
            committedText += step.text ?? "";
            checkpointStepIndex += 1;
            try {
              input.onCheckpoint?.({
                messages: [...checkpointMessages],
                stepIndex: checkpointStepIndex,
                savedAt: Date.now(),
              });
            } catch (err) {
              // Persistence must never break generation: fire-and-forget hook.
              createLogger("AGENT").warn(
                `[AGENT/${opts.name}] checkpoint hook failed: ${err instanceof Error ? err.message : String(err)}`,
              );
            }
          } catch (err) {
            createLogger("AGENT").warn(
              `[AGENT/${opts.name}] checkpoint capture failed: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        },
        onError: ({ error }) => {
          // a cancellation is expected: don't log it as a stream failure
          if (input.signal?.aborted) return;
          createLogger("AGENT").error(`[AGENT/${opts.name}] stream error: ${error instanceof Error ? error.message : String(error)}`);
        },
      });

      let hadError = false;
      let aborted = false;
      let errorMessage = "";
      // Resume the visible answer from the committed prefix; this attempt's
      // deltas append to it.
      let fullText = committedText;
      let usage: AttemptOutcome["usage"];

      for await (const part of result.fullStream) {
        const p = part as Record<string, unknown> & { type: string };
        switch (p.type) {
          case "text-delta": {
            const text = (p.delta ?? p.text ?? "") as string;
            if (text) {
              fullText += text;
              yield { type: "chunk", content: text };
            }
            break;
          }
          case "reasoning-delta": {
            const text = (p.delta ?? p.text ?? "") as string;
            if (text) yield { type: "reasoning", content: text };
            break;
          }
          case "tool-input-start": {
            const toolCallId = typeof p.toolCallId === "string" ? p.toolCallId : "";
            if (!toolCallId || toolStepNos.has(toolCallId)) break;
            stepNo += 1;
            toolStepNos.set(toolCallId, stepNo);
            toolStarts.set(toolCallId, Date.now());
            yield {
              type: "step",
              step: {
                step: stepNo,
                action: String(p.toolName ?? ""),
                status: "start",
              },
            };
            break;
          }
          case "tool-call": {
            const toolInput = (p.input ?? p.args) as Record<string, unknown> | undefined;
            const toolCallId = typeof p.toolCallId === "string" ? p.toolCallId : "";
            const alreadyStarted = toolCallId !== "" ? toolStepNos.get(toolCallId) : undefined;
            const step = alreadyStarted ?? (stepNo += 1);
            if (toolCallId !== "" && alreadyStarted === undefined) {
              toolStepNos.set(toolCallId, step);
              toolStarts.set(toolCallId, Date.now());
            }
            // Second start frame for the same step merges args on the frontend;
            // the watchdog resets while the tool-input arguments were streaming.
            yield {
              type: "step",
              step: {
                step,
                action: String(p.toolName ?? ""),
                status: "start",
                query: typeof toolInput?.query === "string" ? (toolInput.query as string) : undefined,
                args: toolInput ? compactArgs(toolInput) : undefined,
              },
            };
            if (p.toolName === "delegate_to_agent" && typeof toolInput?.agent === "string") {
              lastDelegateAgent = toolInput.agent;
              delegateSeq += 1;
              activeDelegates += 1;
              yield { type: "delegate", agent: lastDelegateAgent, status: "start", active: activeDelegates, index: delegateSeq };
            }
            break;
          }
          case "tool-result": {
            const toolCallId = typeof p.toolCallId === "string" ? p.toolCallId : "";
            const startedAt = toolStarts.get(toolCallId);
            const resultStep = (toolCallId !== "" ? toolStepNos.get(toolCallId) : undefined) ?? stepNo;
            yield {
              type: "step",
              step: (() => {
                const action = String(p.toolName ?? "");
                // Sandbox/code execution output stays inside the sandbox; the
                // transcript only shows that the tool ran, never stdout/stderr.
                const hideResultPreview =
                  action.startsWith("sandbox_") ||
                  action === "run_code" ||
                  action === "run_skill_code";
                return {
                  step: resultStep,
                  action,
                  status: "done",
                  durationMs: startedAt ? Date.now() - startedAt : undefined,
                  ...(hideResultPreview
                    ? {}
                    : {
                        // ai v5 stream part field is `output` (string for local tools)
                        resultPreview: compactResult(p.output),
                      }),
                };
              })(),
            };
            // plan tool (registered on the main agent only): the snapshot was set on
            // the collector during execution → push it right after this step's done
            // frame so the frontend panel advances live instead of at the stream tail.
            if (collector.plan && collector.plan.version !== lastPlanVersion) {
              lastPlanVersion = collector.plan.version;
              yield { type: "plan", plan: collector.plan };
            }
            if (p.toolName === "delegate_to_agent") {
              const toolInput = (p.input ?? p.args) as Record<string, unknown> | undefined;
              const agentName = typeof toolInput?.agent === "string" ? toolInput.agent : lastDelegateAgent;
              activeDelegates = Math.max(0, activeDelegates - 1);
              yield { type: "delegate", agent: agentName, status: "done", active: activeDelegates, index: delegateSeq };
            }
            break;
          }
          case "finish": {
            const u = (p.totalUsage ?? p.usage) as Record<string, unknown> | undefined;
            if (u && typeof u === "object") {
              const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
              usage = {
                inputTokens: num(u.inputTokens),
                outputTokens: num(u.outputTokens),
                totalTokens: num(u.totalTokens),
              };
            }
            break;
          }
          case "abort": {
            // AI SDK emits this when the abortSignal fires (client disconnect /
            // turn cancellation). It is not an error: no retry, no breaker hit.
            aborted = true;
            break;
          }
          case "error": {
            hadError = true;
            const err = p.error;
            errorMessage =
              err instanceof Error ? err.message : typeof err === "string" ? err : JSON.stringify(err);
            if (input.signal?.aborted) {
              // providers may surface a cancellation as an error part
              aborted = true;
              hadError = false;
            }
            break;
          }
          default:
            break;
        }
      }
      return {
        hadError,
        aborted,
        errorMessage,
        retryable: hadError && !aborted && isRetryableError(errorMessage),
        fullText,
        usage,
      };
    }

    // Turn-level retry (mirrors Python error_node): retryable failures abort the
    // attempt, emit a `reset` frame (frontend clears streamed text) and re-run.
    //
    // Two retry classes, in this order:
    //  1) provider connection failures → long-horizon bounded exponential
    //     backoff (agent.providerRetry, 16 attempts by default) with an optional
    //     LLM judge and mid-turn resume from the last completed step;
    //  2) context-length / other retryable failures → the legacy turnRetries
    //     budget (one extra attempt by default).
    const providerRetry = config.agent.providerRetry;
    let attempt = 0; // attempts already started (0 before the first one)
    let last: AttemptOutcome | null = null;
    let history = input.history;
    let contextTrimmed = false;
    // Set when the retry branch already emitted reset + committed-text replay;
    // otherwise the top of the loop emits the plain reset frame.
    let resetReplayed = false;
    // Clear terminal message for exhaustion / judge-abort (overrides last error).
    let terminalError: string | undefined;

    const abortedOutcome = (): AttemptOutcome => ({
      hadError: false,
      aborted: true,
      errorMessage: "",
      retryable: false,
      fullText: committedText,
    });

    while (true) {
      if (attempt > 0 && !resetReplayed) {
        yield { type: "reset" };
        // The next attempt resumes from the checkpoint, so it will not regenerate
        // the committed prefix; replay it after the reset to keep the answer whole
        // (provider retries already did this before their backoff).
        if (committedText) yield { type: "chunk", content: committedText };
      }
      resetReplayed = false;
      attempt += 1;
      let outcome: AttemptOutcome;
      try {
        outcome = yield* runAttempt(history);
      } catch (err) {
        if (input.signal?.aborted || (err as { name?: string }).name === "AbortError") {
          last = abortedOutcome();
          break;
        }
        throw err;
      }
      last = outcome;
      if (outcome.aborted) break; // cancelled: never retry, never emit an error frame
      if (!outcome.hadError) break;

      // Keep the earliest user instruction and the newest complete turn. The
      // checkpoint and current query are never altered: replaying a completed
      // tool or cutting its call/result pair could duplicate side effects.
      if (isContextLengthError(outcome.errorMessage) && !contextTrimmed && (history.length > 1 || ownEntries.length > 0)) {
        contextTrimmed = true;
        let latestUser = -1;
        for (let i = history.length - 1; i >= 0; i--) {
          if (history[i].role === "user") { latestUser = i; break; }
        }
        const lastStart = latestUser >= 0 ? latestUser : Math.max(0, history.length - 1);
        const firstUser = history.findIndex((message) => message.role === "user");
        history = history.length <= 2 && history.length > 1 ? [history[firstUser >= 0 ? firstUser : history.length - 1]] : [
          ...(firstUser >= 0 && firstUser < lastStart ? [history[firstUser]] : []),
          ...history.slice(lastStart),
        ];
        ownEntries = [];
        createLogger("AGENT").warn(`[AGENT/${opts.name}] context length exceeded, retained ${history.length} history entries, cleared agent recent context, retrying`);
        continue;
      }

      // Provider connection failures: bounded exponential backoff, optional LLM
      // judge, and mid-turn resume from the checkpoint (completed steps are NOT
      // re-executed; the retried attempt starts from checkpointMessages).
      if (outcome.retryable && isProviderConnectionError(outcome.errorMessage)) {
        if (attempt >= providerRetry.maxAttempts) {
          terminalError = `模型服务连续 ${providerRetry.maxAttempts} 次连接失败，已终止。请稍后重试（最后错误：${shortError(outcome.errorMessage, 200)}）`;
          createLogger("AGENT").error(
            `[AGENT/${opts.name}] provider retries exhausted after ${attempt} attempts: ${shortError(outcome.errorMessage)}`,
          );
          break;
        }
        const delayMs = Math.min(providerRetry.maxDelayMs, providerRetry.baseDelayMs * 2 ** (attempt - 1));
        // The judge is a stability probe, never a gate: any judge failure (timeout,
        // network, unparsable answer) defaults to continuing with the retry.
        if (providerRetry.judge) {
          const judge = opts.retryJudge ?? defaultRetryJudge;
          let verdict: RetryVerdict = "continue";
          try {
            verdict = await judge({
              agentName: opts.name,
              attempt,
              maxAttempts: providerRetry.maxAttempts,
              delayMs,
              errorMessage: outcome.errorMessage,
              committedText,
              stepIndex: checkpointStepIndex,
              ...(input.uid !== undefined ? { uid: input.uid } : {}),
              ...(input.signal ? { signal: input.signal } : {}),
            });
          } catch (err) {
            createLogger("AGENT").warn(
              `[AGENT/${opts.name}] retry judge failed (default continue): ${err instanceof Error ? err.message : String(err)}`,
            );
            verdict = "continue";
          }
          if (input.signal?.aborted) {
            last = abortedOutcome();
            break;
          }
          if (verdict === "abort") {
            terminalError = `连接持续失败，重试判断器建议终止本轮（已尝试 ${attempt} 次，最后错误：${shortError(outcome.errorMessage, 200)}）`;
            createLogger("AGENT").warn(`[AGENT/${opts.name}] retry judge requested abort after ${attempt} attempts`);
            break;
          }
        }
        // Keep the SSE stream alive across the backoff: the retry frame is a real
        // frame (idle watchdog / proxies see activity). When text from completed
        // steps was already shown, reset the client and replay that committed
        // prefix so the user's answer continues seamlessly after the reconnect.
        yield {
          type: "retry",
          attempt: attempt + 1,
          maxAttempts: providerRetry.maxAttempts,
          delayMs,
          message: `模型服务连接中断，${Math.round(delayMs / 1000)} 秒后重试（第 ${attempt + 1}/${providerRetry.maxAttempts} 次尝试）`,
        };
        if (committedText) {
          yield { type: "reset" };
          yield { type: "chunk", content: committedText };
          resetReplayed = true;
        }
        createLogger("AGENT").warn(
          `[AGENT/${opts.name}] provider connection error (attempt ${attempt}/${providerRetry.maxAttempts}), retrying in ${delayMs}ms: ${shortError(outcome.errorMessage)}`,
        );
        // Long backoffs (up to 10 min) must not look like a dead stream: keep
        // emitting retry frames every 30s so the SSE idle watchdog / proxies see
        // activity until the next provider attempt.
        let remaining = delayMs;
        while (remaining > 0) {
          const step = Math.min(30_000, remaining);
          await sleepAbortable(step, input.signal);
          if (input.signal?.aborted) {
            last = abortedOutcome();
            break;
          }
          remaining -= step;
          if (remaining > 0) {
            yield {
              type: "retry",
              attempt: attempt + 1,
              maxAttempts: providerRetry.maxAttempts,
              delayMs: remaining,
              message: "等待模型服务恢复，约 " + Math.ceil(remaining / 1000) + " 秒后重试（第 " + (attempt + 1) + "/" + providerRetry.maxAttempts + " 次尝试）",
            };
          }
        }
        if (input.signal?.aborted) {
          last = abortedOutcome();
          break;
        }
        continue;
      }

      // Legacy budget for non-connection retryable failures (e.g. provider
      // overload wordings outside the connection class): one extra attempt.
      if (outcome.retryable && attempt <= config.agent.turnRetries) {
        createLogger("AGENT").warn(`[AGENT/${opts.name}] retryable error, retry attempt=${attempt}`);
        continue;
      }
      break;
    }
    const { fullText, usage, aborted } = last!;

    // Persist the distilled exchange into this agent's private context (write-side
    // pollution control: only task → final answer, never tool-call noise), then
    // schedule its own compression.
    if (binding && input.chatSessionId && derivedContextEnabled && !aborted && fullText.trim()) {
      const now = Date.now();
      try {
        const appendOptions =
          input.historyVersion !== undefined ? { historyVersion: input.historyVersion } : undefined;
        await binding.port.append(
          input.chatSessionId,
          opts.name,
          { role: "user", content: excerptWithTail(input.query, 2000), createdAt: now },
          appendOptions,
        );
        await binding.port.append(
          input.chatSessionId,
          opts.name,
          { role: "assistant", content: excerptWithTail(fullText, 4000), createdAt: now },
          appendOptions,
        );
        binding.compression?.scheduleAgent(input.chatSessionId, opts.name, binding.port);
      } catch (err) {
        createLogger("AGENT").warn(`[AGENT/${opts.name}] own-context persist failed: ${err instanceof Error ? err.message : err}`);
      }
    }

    // Stream tail: plan fallback → artifact → sources → interact → error? → done (mirrors the Python
    // agent_sse tail order; the structured interaction frame lands right before the closing frames so the
    // frontend renders it last). The fallback only fires when the final plan mutation never reached a
    // step boundary (normal path: emitted live in the tool-result branch above).
    if (collector.plan && collector.plan.version !== lastPlanVersion) {
      lastPlanVersion = collector.plan.version;
      yield { type: "plan", plan: collector.plan };
    }
    if (collector.artifacts.length > 0) {
      yield { type: "artifact", artifacts: collector.artifacts };
    }
    yield { type: "sources", sources: collector.sources.slice(0, 5) };
    for (const interaction of collector.interactions) {
      yield { type: "interact", interact: interaction };
    }
    if (last!.hadError && !aborted) {
      yield { type: "error", message: terminalError ?? (last!.errorMessage || "agent 执行失败") };
    } else if (!aborted && !fullText.trim() && collector.interactions.length === 0 && collector.artifacts.length === 0) {
      // loop ended without an answer (max steps reached / model produced nothing) —
      // an empty assistant bubble is worse than an explicit failure
      yield {
        type: "error",
        message:
          "模型未返回有效内容（本轮最多 " +
          (opts.maxSteps ?? maxStepsFor(opts.name)) +
          " 个工具步数，可能已用尽）；请拆分问题、缩小检索范围后重试。若工具报缺依赖/命令失败，按提示修正后重试。",
      };
    }
    // Include delegated sub-agent usage: the outer streamText usage only covers the
    // main agent, while billing/quota must account for the whole turn.
    const turnUsage = sumUsage([...(usage ? [usage] : []), ...collector.delegatedUsage]);
    yield { type: "usage", usage: turnUsage ?? {} };
    yield { type: "done" };
  }

  return {
    name: opts.name,
    description: opts.description,
    run,
  };
}
