import { generateObject } from "ai";
import type { LanguageModel } from "ai";
import { z } from "zod";
import { isAiGatewayConfigured } from "../../infra/ai-gateway.js";
import { createGatewayModel } from "../../llm/provider.js";
import { aiTelemetry } from "../../llm/tracing.js";
import {
  ACADEMIC_STAGE_LABELS,
  type AcademicDocumentRepository,
  type AcademicEventRepository,
  type AcademicLiteratureRepository,
  type AcademicProjectRepository,
  type AcademicStage,
} from "../../repository/academic.js";
import type { ResearchStageGateService } from "./research-stage-gates.js";
import { AcademicError } from "./academic.js";

/**
 * AI-generated per-stage guidance.
 *
 * The workbench no longer lets users type "阶段建议": the card is read-only and
 * the only way to fill it is this service, which asks the platform model for
 * grounded, stage-specific next steps and persists the result on the project
 * (project.advice[stage]) so the brief/event stream and other clients see it.
 * Missing gateway -> 503; model/network failure -> 502; no partial write.
 */
const adviceSchema = z.object({ advice: z.string().default("") });
type AdviceModelOutput = z.infer<typeof adviceSchema>;

export type StageAdviceGenerator = (args: {
  model: LanguageModel;
  system: string;
  prompt: string;
  uid: string;
}) => Promise<AdviceModelOutput>;

const defaultGenerator: StageAdviceGenerator = async (args) => {
  const { object } = await generateObject({
    model: args.model,
    schema: adviceSchema,
    system: args.system,
    prompt: args.prompt,
    temperature: 0.4,
    maxRetries: 2,
    ...aiTelemetry("academic.stage_advice"),
  });
  return object as AdviceModelOutput;
};

export interface StageAdviceDeps {
  projects: Pick<AcademicProjectRepository, "get" | "update">;
  literature?: Pick<AcademicLiteratureRepository, "count" | "list">;
  documents?: Pick<AcademicDocumentRepository, "listDocuments">;
  events?: Pick<AcademicEventRepository, "append">;
  gates?: Pick<ResearchStageGateService, "evaluate">;
  generate?: StageAdviceGenerator;
  model?: LanguageModel;
  enabled?: boolean;
  modelId?: string;
}

export interface StageAdviceResult {
  projectId: string;
  stage: AcademicStage;
  stageLabel: string;
  advice: string;
  generatedAt: number;
}

const SYSTEM_PROMPT =
  "你是一位有经验的中文科研导师（可对应中文/英文论文）。" +
  "请针对用户项目的当前阶段，输出具体、可执行、有优先级的阶段建议（Markdown 无序列表，3-6 条，每条 1-2 句）。" +
  "建议必须基于给定的项目状态（阶段、计划任务、门禁缺失、文献与稿件情况）；" +
  "不得编造文献、数据、实验结果或期刊政策；信息不足时明确写“需先确认/补充”。" +
  "不要输出与当前阶段无关的泛泛而谈，不要输出可直接粘贴的论文正文。";

const MAX_PLAN_TASKS = 12;
const MAX_ADVICE_CHARS = 8000;

/** Build a bounded, deterministic prompt from stored project state. */
function buildPrompt(input: {
  project: Awaited<ReturnType<AcademicProjectRepository["get"]>>;
  stage: AcademicStage;
  literatureCount?: number;
  documents?: Awaited<ReturnType<AcademicDocumentRepository["listDocuments"]>>;
  gateMissing: string[];
  gateReady?: boolean;
}): string {
  const p = input.project;
  if (!p) return "";
  const lines: string[] = [];
  lines.push("项目标题：" + p.title);
  lines.push("阶段：" + ACADEMIC_STAGE_LABELS[input.stage] + "（" + input.stage + "）");
  lines.push("论文类型：" + p.paperType + (p.field ? "；领域：" + p.field : ""));
  if (p.targetJournal) lines.push("目标期刊/会议：" + p.targetJournal);
  if (p.deadline) lines.push("截止日期：" + p.deadline);
  if (p.researchQuestion) lines.push("研究问题：" + p.researchQuestion.slice(0, 1200));
  if (p.objectives?.length) lines.push("研究目标：" + p.objectives.slice(0, 10).join("；").slice(0, 1200));
  if (p.keywords?.length) lines.push("关键词：" + p.keywords.slice(0, 20).join("、"));
  if (p.contributions?.length) lines.push("贡献：" + p.contributions.slice(0, 10).join("；").slice(0, 1200));
  const stageState = p.stages[input.stage];
  if (stageState) {
    lines.push("阶段状态：" + stageState.status + (stageState.note ? "；备注：" + stageState.note.slice(0, 500) : ""));
  }
  const tasks = (p.plans[input.stage] ?? []).slice(0, MAX_PLAN_TASKS);
  if (tasks.length > 0) {
    lines.push(
      "阶段计划：" +
        tasks.map((t) => (t.done ? "[x] " : "[ ] ") + t.title + (t.note ? "（" + t.note + "）" : "")).join("；"),
    );
  }
  if (input.gateMissing.length > 0) lines.push("门禁未通过项：" + input.gateMissing.slice(0, 8).join("；"));
  else if (input.gateReady === true) lines.push("门禁状态：已就绪");
  if (input.literatureCount !== undefined) lines.push("项目文献库：" + input.literatureCount + " 篇");
  if (input.documents && input.documents.length > 0) {
    lines.push(
      "稿件：" +
        input.documents
          .slice(0, 6)
          .map((d) => d.title + "（章节 " + d.sections.length + "，有内容 " + d.sections.filter((s) => s.content.trim().length > 0).length + "）")
          .join("；"),
    );
  }
  lines.push("请输出该阶段现在最值得做的 3-6 条建议（Markdown 无序列表），首条必须是当前最优先动作。");
  return lines.join("\n");
}

export class StageAdviceService {
  constructor(private readonly deps: StageAdviceDeps) {}

  async generate(uid: string, projectId: string, stage: AcademicStage): Promise<StageAdviceResult> {
    const enabled = this.deps.enabled ?? isAiGatewayConfigured();
    if (!enabled) throw new AcademicError(503, "AI 阶段建议未启用：未配置 AI 网关（AI_GATEWAY__API_KEY）。");
    const project = await this.deps.projects.get(uid, projectId);
    if (!project) throw new AcademicError(404, "项目不存在或无权访问");

    let literatureCount: number | undefined;
    try {
      literatureCount = await this.deps.literature?.count(uid, projectId);
    } catch {
      literatureCount = undefined;
    }
    let documents: Awaited<ReturnType<AcademicDocumentRepository["listDocuments"]>> | undefined;
    try {
      documents = await this.deps.documents?.listDocuments(uid, projectId);
    } catch {
      documents = undefined;
    }
    let gateMissing: string[] = [];
    let gateReady: boolean | undefined;
    if (this.deps.gates) {
      try {
        const report = await this.deps.gates.evaluate(uid, projectId);
        const current = report.report.find((entry) => entry.stage === stage);
        gateMissing = current?.missing ?? [];
        gateReady = current?.ready;
      } catch {
        // Gate state is advisory for advice generation; ignore evaluation failures.
      }
    }

    const model =
      this.deps.model ??
      createGatewayModel("academic_stage_advice", {
        uid,
        temperature: 0.4,
        ...(this.deps.modelId && this.deps.modelId.trim() !== "" ? { model: this.deps.modelId.trim() } : {}),
      });
    const generate = this.deps.generate ?? defaultGenerator;
    let output: AdviceModelOutput;
    try {
      output = await generate({
        model,
        system: SYSTEM_PROMPT,
        prompt: buildPrompt({ project, stage, literatureCount, documents, gateMissing, gateReady }),
        uid,
      });
    } catch (err) {
      throw new AcademicError(502, "AI 阶段建议生成失败：" + (err instanceof Error ? err.message : String(err)));
    }
    const advice = output.advice.trim().slice(0, MAX_ADVICE_CHARS);
    if (!advice) throw new AcademicError(502, "AI 阶段建议生成失败：模型返回为空。");

    const updated = await this.deps.projects.update(uid, projectId, {
      advice: { ...project.advice, [stage]: advice },
    });
    if (!updated) throw new AcademicError(404, "项目不存在或无权访问");
    await this.deps.events
      ?.append(uid, projectId, "advice.generated", {
        stage,
        preview: advice.slice(0, 120),
        length: advice.length,
      })
      .catch(() => undefined);

    return {
      projectId,
      stage,
      stageLabel: ACADEMIC_STAGE_LABELS[stage],
      advice,
      generatedAt: Date.now(),
    };
  }
}
