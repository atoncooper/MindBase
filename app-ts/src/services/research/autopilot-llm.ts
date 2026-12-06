/**
 * LLM Autopilot suggestion mode (research P2 item 13).
 *
 * Sits on top of the deterministic ResearchAutopilotService: instead of
 * executing anything, a tick reads the project state (stage/gates/recent
 * events/literature count) and asks the platform LLM for up to five concrete
 * next actions with a reason, a risk level and whether human approval is
 * required.
 *
 * Hard safety invariants:
 * - a tick NEVER executes an experiment, NEVER advances a stage, NEVER writes
 *   an "approved" status and never consumes an approval; it only reads state and
 *   generates text;
 * - the deterministic gate engine is only read (evaluate), never applied;
 * - the daily budget and the enabled switch come from config
 *   (academic.p1p2.llmAutopilot); mode ("off"/"suggest") + budget can be
 *   overridden per project at runtime;
 * - suggestions and the last tick summary are kept in process memory and the
 *   project event feed (audit), never in the project record itself.
 */
import { generateObject } from "ai";
import { z } from "zod";
import { createGatewayModel } from "../../llm/provider.js";
import {
  ACADEMIC_STAGE_LABELS,
  type AcademicEventRepository,
  type AcademicLiteratureRepository,
  type AcademicProject,
  type AcademicProjectRepository,
} from "../../repository/academic.js";
import type { ResearchStageGateService } from "./research-stage-gates.js";
import { formatDateIn } from "../../utils/datetime.js";
import { createLogger } from "../../logger.js";

const log = createLogger("AUTOPILOT-LLM");

/** Domain error mapped onto an HTTP status by the route layer. */
export class LlmAutopilotError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "LlmAutopilotError";
  }
}

/** Supported LLM autopilot modes: off = suggestions disabled, suggest = generate only. */
export const LLM_AUTOPILOT_MODES = ["off", "suggest"] as const;
/** One LLM autopilot mode (see LLM_AUTOPILOT_MODES). */
export type LlmAutopilotMode = (typeof LLM_AUTOPILOT_MODES)[number];

/** Risk bucket of one suggestion (informational; nothing is auto-executed). */
export type LlmAutopilotRisk = "low" | "medium" | "high";

/** One suggested next action. */
export interface LlmAutopilotSuggestion {
  id: string;
  title: string;
  reason: string;
  risk: LlmAutopilotRisk;
  /** true = a human must approve / perform this step before any system action */
  requiresApproval: boolean;
  /** optional copy-pastable next step (tool call shape), never executed here */
  action?: string;
}

/** Per-project LLM autopilot state exposed by GET (suggestions are process-local). */
export interface LlmAutopilotState {
  enabled: boolean;
  mode: LlmAutopilotMode;
  /** max suggestion-generating ticks per local day (1-100) */
  budget: number;
  actionsToday: number;
  /** local calendar day "YYYY-MM-DD" */
  day: string;
  lastActions: LlmAutopilotSuggestion[];
  lastTickAt?: number;
  lastResult?: string;
  updatedAt: number;
}

/** One tick result: skipped ticks carry a reason, successful ticks carry suggestions. */
export interface LlmAutopilotTickResult {
  skipped: boolean;
  reason?: string;
  mode: LlmAutopilotMode;
  budget: number;
  actionsToday: number;
  day: string;
  suggestions: LlmAutopilotSuggestion[];
  lastTickAt?: number;
  lastResult?: string;
}

/** Config-backed defaults injected by the composition root. */
export interface LlmAutopilotConfig {
  enabled: boolean;
  mode: LlmAutopilotMode;
  budget: number;
  maxSuggestions: number;
}

/** Injectable LLM call: returns the raw structured object (tests pass a fake). */
export type LlmAutopilotGenerator = (args: {
  uid: string;
  projectId: string;
  prompt: string;
  maxSuggestions: number;
}) => Promise<unknown>;

/** Structured-output schema (mirrors the suggestion contract). */
export const llmAutopilotSchema = z.object({
  suggestions: z
    .array(
      z.object({
        title: z.string(),
        reason: z.string().default(""),
        risk: z.string().default("medium"),
        requiresApproval: z.boolean().default(true),
        action: z.string().default(""),
      }),
    )
    .default([]),
});

const defaultGenerator: LlmAutopilotGenerator = async (args) => {
  const model = createGatewayModel("academic_autopilot_llm", {
    uid: args.uid,
    temperature: 0.2,
  });
  const { object } = await generateObject({
    model,
    schema: llmAutopilotSchema,
    prompt: args.prompt,
    maxRetries: 1,
  });
  return object;
};

/** Composition-root injected collaborators. */
export interface LlmAutopilotServiceDeps {
  projects: Pick<AcademicProjectRepository, "get">;
  literature: Pick<AcademicLiteratureRepository, "list">;
  events?: Pick<AcademicEventRepository, "listEvents" | "append">;
  /** read-only gate report (never apply()); absent = prompt omits gate details */
  gates?: Pick<ResearchStageGateService, "evaluate">;
  config: LlmAutopilotConfig;
  /** injectable for tests; default = platform gateway structured output */
  generate?: LlmAutopilotGenerator;
  /** clock injection for tests; defaults to Date.now. */
  now?: () => number;
}

/** Process-local state per (uid, projectId); never persisted. */
interface StoredState {
  mode: LlmAutopilotMode;
  budget: number;
  actionsToday: number;
  day: string;
  lastActions: LlmAutopilotSuggestion[];
  lastTickAt?: number;
  lastResult?: string;
  updatedAt: number;
}

const MAX_SUGGESTIONS = 5;
const MAX_BUDGET = 100;
const MAX_TITLE_CHARS = 160;
const MAX_REASON_CHARS = 600;
const MAX_ACTION_CHARS = 300;

/**
 * LLM Autopilot service: settings read/update + one manual suggestion tick.
 * Deliberately has no execute() method: every suggestion is advisory.
 */
export class LlmAutopilotService {
  private readonly states = new Map<string, StoredState>();

  constructor(private readonly deps: LlmAutopilotServiceDeps) {}

  /** Effective settings for the project (config defaults + runtime overrides). */
  async get(uid: string, projectId: string): Promise<LlmAutopilotState> {
    await this.requireProject(uid, projectId);
    return this.publicState(uid, projectId, this.stateFor(uid, projectId));
  }

  /**
   * Update mode/budget for this project (runtime override, process-local).
   * Accepts maxActionsPerDay as an alias for budget (the deterministic
   * autopilot uses that name).
   */
  async update(uid: string, projectId: string, body: unknown): Promise<LlmAutopilotState> {
    await this.requireProject(uid, projectId);
    const b = (body ?? {}) as Record<string, unknown>;
    if (typeof b !== "object" || Array.isArray(b)) {
      throw new LlmAutopilotError(422, "请求体必须是 JSON 对象");
    }
    const at = this.now();
    const state = this.rollDay(uid, projectId, at);
    if (b.mode !== undefined) {
      if (typeof b.mode !== "string" || !(LLM_AUTOPILOT_MODES as readonly string[]).includes(b.mode)) {
        throw new LlmAutopilotError(422, "mode 必须是 off 或 suggest");
      }
      state.mode = b.mode as LlmAutopilotMode;
    }
    const rawBudget = b.budget !== undefined ? b.budget : b.maxActionsPerDay;
    if (rawBudget !== undefined) {
      const budget = Number(rawBudget);
      if (!Number.isInteger(budget) || budget < 1 || budget > MAX_BUDGET) {
        throw new LlmAutopilotError(422, "budget 必须是 1-100 的整数");
      }
      state.budget = budget;
    }
    state.updatedAt = at;
    this.states.set(stateKey(uid, projectId), state);
    return this.publicState(uid, projectId, state);
  }

  /**
   * One manual suggestion tick. Never mutates the project: reads state, asks the
   * LLM, normalizes at most five suggestions, appends one audit event and
   * returns. Budget/disabled/mode gating happens before any LLM call.
   */
  async tick(uid: string, projectId: string): Promise<LlmAutopilotTickResult> {
    const project = await this.requireProject(uid, projectId);
    if (!this.deps.config.enabled) {
      throw new LlmAutopilotError(503, "LLM Autopilot 未启用（academic.p1p2.llmAutopilot.enabled=false）。");
    }
    const at = this.now();
    const state = this.rollDay(uid, projectId, at);
    const base = {
      mode: state.mode,
      budget: state.budget,
      actionsToday: state.actionsToday,
      day: state.day,
    };
    if (state.mode === "off") {
      return {
        skipped: true,
        reason: "LLM Autopilot 未启用（off），不会生成建议。",
        ...base,
        suggestions: [],
      };
    }
    if (state.actionsToday >= state.budget) {
      return {
        skipped: true,
        reason:
          "今日建议预算已用完（" +
          state.actionsToday +
          "/" +
          state.budget +
          "），明日自动重置。",
        ...base,
        suggestions: [],
      };
    }

    const context = await this.collectContext(uid, project);
    const prompt = buildLlmAutopilotPrompt(context, this.deps.config.maxSuggestions);
    const generate = this.deps.generate ?? defaultGenerator;
    let raw: unknown;
    try {
      raw = await generate({
        uid,
        projectId,
        prompt,
        maxSuggestions: this.deps.config.maxSuggestions,
      });
    } catch (err) {
      throw new LlmAutopilotError(
        502,
        "LLM Autopilot 建议生成失败（LLM 不可用或返回异常）：" +
          (err instanceof Error ? err.message : String(err)),
      );
    }
    const suggestions = normalizeSuggestions(raw, this.deps.config.maxSuggestions);
    state.actionsToday += 1;
    state.lastActions = suggestions;
    state.lastTickAt = at;
    state.lastResult =
      suggestions.length > 0
        ? "suggest：生成 " + suggestions.length + " 条建议（未执行任何动作）"
        : "suggest：模型未返回可用建议";
    state.updatedAt = at;
    this.states.set(stateKey(uid, projectId), state);
    await this.event(uid, projectId, "autopilot.llm.suggestions", {
      count: suggestions.length,
      titles: suggestions.map((suggestion) => suggestion.title),
    });
    log.info(
      "[AUTOPILOT-LLM] tick uid=%s project=%s suggestions=%s budget=%s/%s",
      uid,
      projectId,
      suggestions.length,
      state.actionsToday,
      state.budget,
    );
    return {
      skipped: false,
      mode: state.mode,
      budget: state.budget,
      actionsToday: state.actionsToday,
      day: state.day,
      suggestions,
      lastTickAt: state.lastTickAt,
      lastResult: state.lastResult,
    };
  }

  // ---- internals ----------------------------------------------------------

  /** Read-only context for the prompt: project summary, gate report, recent events, library. */
  private async collectContext(uid: string, project: AcademicProject): Promise<LlmAutopilotContext> {
    let gateMissing: string[] = [];
    let gateReady: boolean | undefined;
    let taskCount = 0;
    let doneCount = 0;
    if (this.deps.gates) {
      try {
        const report = await this.deps.gates.evaluate(uid, project.id);
        const current = report.report.find((entry) => entry.stage === project.stage);
        gateMissing = current?.missing ?? [];
        gateReady = current?.ready;
        taskCount = current?.taskCount ?? 0;
        doneCount = current?.doneCount ?? 0;
      } catch (err) {
        log.warn(
          "[AUTOPILOT-LLM] gate evaluate failed project=%s: %s",
          project.id,
          err instanceof Error ? err.message : String(err),
        );
      }
    }
    let recentEvents: Array<{ type: string; createdAt: number }> = [];
    if (this.deps.events) {
      try {
        recentEvents = (await this.deps.events.listEvents(uid, project.id, 10)).map((event) => ({
          type: event.type,
          createdAt: event.createdAt,
        }));
      } catch (err) {
        log.warn(
          "[AUTOPILOT-LLM] event list failed project=%s: %s",
          project.id,
          err instanceof Error ? err.message : String(err),
        );
      }
    }
    let literatureCount = 0;
    try {
      literatureCount = (await this.deps.literature.list(uid, project.id)).length;
    } catch (err) {
      log.warn(
        "[AUTOPILOT-LLM] literature list failed project=%s: %s",
        project.id,
        err instanceof Error ? err.message : String(err),
      );
    }
    return { project, gateMissing, gateReady, taskCount, doneCount, recentEvents, literatureCount };
  }

  private stateFor(uid: string, projectId: string): StoredState {
    const key = stateKey(uid, projectId);
    const existing = this.states.get(key);
    if (existing) return existing;
    const state: StoredState = {
      mode: this.deps.config.mode,
      budget: this.deps.config.budget,
      actionsToday: 0,
      day: this.today(),
      lastActions: [],
      updatedAt: 0,
    };
    this.states.set(key, state);
    return state;
  }

  /** Roll the local-day counter over on first access of a new day. */
  private rollDay(uid: string, projectId: string, at: number): StoredState {
    const state = this.stateFor(uid, projectId);
    const day = formatDateIn(new Date(at));
    if (state.day !== day) {
      state.day = day;
      state.actionsToday = 0;
    }
    return state;
  }

  private publicState(uid: string, projectId: string, state: StoredState): LlmAutopilotState {
    return {
      enabled: this.deps.config.enabled,
      mode: state.mode,
      budget: state.budget,
      actionsToday: state.actionsToday,
      day: state.day,
      lastActions: state.lastActions.map((suggestion) => ({ ...suggestion })),
      ...(state.lastTickAt !== undefined ? { lastTickAt: state.lastTickAt } : {}),
      ...(state.lastResult !== undefined ? { lastResult: state.lastResult } : {}),
      updatedAt: state.updatedAt,
    };
  }

  private async requireProject(uid: string, projectId: string): Promise<AcademicProject> {
    const id = requireText(projectId, "projectId", 100);
    const project = await this.deps.projects.get(uid, id);
    if (!project) throw new LlmAutopilotError(404, "项目不存在或无权访问");
    if (project.archivedAt !== undefined) {
      throw new LlmAutopilotError(404, "项目已在回收站，请先恢复后再操作");
    }
    return project;
  }

  private async event(
    uid: string,
    projectId: string,
    type: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    try {
      await this.deps.events?.append(uid, projectId, type, payload, "agent");
    } catch (err) {
      log.warn(
        "[AUTOPILOT-LLM] event append failed type=%s project=%s: %s",
        type,
        projectId,
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private today(): string {
    return formatDateIn(new Date(this.now()));
  }
}

// ---------------------------------------------------------------------------
// Prompt building + normalization (pure, exported for tests)
// ---------------------------------------------------------------------------

/** Read-only context fed to the prompt. */
export interface LlmAutopilotContext {
  project: AcademicProject;
  gateMissing: string[];
  gateReady?: boolean;
  taskCount: number;
  doneCount: number;
  recentEvents: Array<{ type: string; createdAt: number }>;
  literatureCount: number;
}

/**
 * Build the structured-output prompt. The model is told explicitly that it only
 * proposes actions and must never claim to perform them; approval-requiring
 * steps must be marked requiresApproval=true.
 */
export function buildLlmAutopilotPrompt(context: LlmAutopilotContext, maxSuggestions: number): string {
  const { project } = context;
  const stageLabel = ACADEMIC_STAGE_LABELS[project.stage];
  const eventLines =
    context.recentEvents.length > 0
      ? context.recentEvents.map((event) => "- " + event.type).join("\n")
      : "- （暂无事件）";
  return [
    "你是科研项目的自动化助理。请根据项目当前状态，给出最多 " + maxSuggestions + " 条下一步行动建议。",
    "",
    "安全约束（必须遵守）：",
    "1. 你只产出建议，绝不执行任何操作；不要声称已经执行。",
    "2. 任何提交实验、投稿、审批/approved、删除数据等敏感动作必须 requiresApproval=true。",
    "3. 建议必须具体、可在一次操作内完成，并说明理由。",
    "4. risk 只能是 low / medium / high。",
    "",
    "项目状态：",
    "- 标题：" + project.title,
    "- 当前阶段：" + stageLabel + "（" + project.stage + "）",
    "- 自动化模式：autoMode=" + (project.autoMode ?? "off") + "，autopilot 不做任何自动执行",
    "- 阶段门禁就绪：" + (context.gateReady === undefined ? "未知" : context.gateReady ? "是" : "否"),
    "- 计划任务完成：" + context.doneCount + "/" + context.taskCount,
    "- 缺口：" + (context.gateMissing.length > 0 ? context.gateMissing.join("；") : "无"),
    "- 文献库数量：" + context.literatureCount,
    "- 截止日期：" + (project.deadline || "未填写"),
    "",
    "最近项目事件：",
    eventLines,
    "",
    "请返回 JSON：{\"suggestions\":[{\"title\":\"...\",\"reason\":\"...\",\"risk\":\"low|medium|high\",\"requiresApproval\":true,\"action\":\"可选的下一步调用形态\"}]}。",
  ].join("\n");
}

/**
 * Accept the model's structured object (or a bare array), normalize fields and
 * cap the list. Invalid items are dropped; an empty title is never a suggestion.
 */
export function normalizeSuggestions(raw: unknown, maxSuggestions: number): LlmAutopilotSuggestion[] {
  const list = Array.isArray(raw)
    ? raw
    : isRecord(raw) && Array.isArray(raw.suggestions)
      ? raw.suggestions
      : [];
  const limit = Math.max(1, Math.min(MAX_SUGGESTIONS, Math.trunc(Number(maxSuggestions)) || MAX_SUGGESTIONS));
  const out: LlmAutopilotSuggestion[] = [];
  for (const item of list) {
    if (!isRecord(item)) continue;
    const title = typeof item.title === "string" ? item.title.trim().slice(0, MAX_TITLE_CHARS) : "";
    if (!title) continue;
    const reason =
      typeof item.reason === "string" && item.reason.trim()
        ? item.reason.trim().slice(0, MAX_REASON_CHARS)
        : "按当前项目状态建议推进下一步。";
    const risk = normalizeRisk(item.risk);
    const requiresApproval =
      typeof item.requiresApproval === "boolean" ? item.requiresApproval : risk !== "low";
    const action =
      typeof item.action === "string" && item.action.trim()
        ? item.action.trim().slice(0, MAX_ACTION_CHARS)
        : undefined;
    out.push({
      id: "llm-s" + (out.length + 1),
      title,
      reason,
      risk,
      requiresApproval,
      ...(action ? { action } : {}),
    });
    if (out.length >= limit) break;
  }
  return out;
}

function normalizeRisk(raw: unknown): LlmAutopilotRisk {
  if (typeof raw !== "string") return "medium";
  const value = raw.trim().toLowerCase();
  return value === "low" || value === "high" || value === "medium" ? value : "medium";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stateKey(uid: string, projectId: string): string {
  return uid + "|" + projectId;
}

function requireText(value: unknown, field: string, max: number): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new LlmAutopilotError(422, field + " 不能为空");
  }
  const trimmed = value.trim();
  if (trimmed.length > max) throw new LlmAutopilotError(422, field + " 过长（上限 " + max + " 字符）");
  return trimmed;
}
