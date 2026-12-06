/**
 * /academic/* writing-delivery REST surface (1.0.25 P1).
 *
 * Registered by the composition root only; the route layer stays thin:
 * uid comes from the gateway request context (X-Uid), domain work lives in
 * services/research/*, and every error is { detail } (401/404/422/503/429/...).
 *
 * Endpoints:
 * - POST   /academic/documents/:documentId/render
 * - GET|POST /academic/documents/:documentId/compliance
 * - POST   /academic/documents/:documentId/review-simulation
 * - POST   /academic/documents/:documentId/language-check
 * - GET    /academic/documents/:documentId/export/pdf
 * - GET|POST /academic/projects/:projectId/figures
 * - GET|POST /academic/documents/:documentId/figures
 * - PATCH|DELETE /academic/figures/:figId
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { getRequestContext } from "../../../context/request-context.js";
import { AcademicError, type AcademicService } from "../../../services/research/academic.js";
import {
  RESEARCH_FIGURE_KINDS,
  type ResearchFigure,
  type ResearchFigureInput,
  type ResearchFigureKind,
  type ResearchFigurePatch,
  type ResearchFigureRepository,
  type ResearchFigureSource,
} from "../../../repository/research-artifacts.js";
import type { ResearchComplianceService, VenueRequirementsStructured } from "../../../services/research/compliance.js";
import type { ReviewerSimulationService } from "../../../services/research/reviewer-simulation.js";
import type { LanguageCheckOptions, LanguageCheckService } from "../../../services/research/language-check.js";
import type { PdfExportService } from "../../../services/research/pdf-export.js";
import type { ManuscriptDocxService } from "../../../services/research/manuscript-docx.js";
import type { QuotaService } from "../../../services/quota.js";
import { figureLabel, numberFigures, type NumberedFigure } from "../../../services/research/figures.js";

/** One figure row as the UI sees it: repository fields + resolved number/label. */
export type FigureView = NumberedFigure;

/** Injected services; optional ones answer 503 on their endpoints when absent. */
export interface AcademicWritingRouteDeps {
  /** project/document ownership + rendered markdown/latex (services/research/academic.ts) */
  academic: AcademicService;
  /** figures/tables library (repository/research-artifacts.ts contract) */
  figures?: ResearchFigureRepository;
  /** venue compliance checker; absent = /compliance 503 */
  compliance?: ResearchComplianceService;
  /** LLM review simulation; absent = /review-simulation 503 */
  reviewerSimulation?: ReviewerSimulationService;
  /** local language lint + similarity; absent = /language-check 503 */
  languageCheck?: LanguageCheckService;
  /** DOCX -> PDF converter; absent = /export/pdf 503 */
  pdfExport?: PdfExportService;
  /** DOCX authoring (Word buffer for the PDF hop); absent = /export/pdf 503 */
  manuscriptDocx?: Pick<ManuscriptDocxService, "exportDocxBuffer">;
  /** optional export/analysis quota; absent = unlimited */
  quota?: Pick<QuotaService, "consumeKind">;
}

/** Figure key used inside [[fig:key]] / [[table:key]] tokens. */
const FIGURE_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
const MAX_FIGURE_TITLE = 300;
const MAX_FIGURE_CAPTION = 4000;
const MAX_SOURCE_FIELD = 20000;

/** RFC 5987 attachment header for a generated PDF (UTF-8 percent-encoded). */
function pdfContentDisposition(title: string): string {
  const fileName = encodeURIComponent((title.trim() || "manuscript") + ".pdf").replace(/'/g, "%27");
  return "attachment; filename*=UTF-8''" + fileName;
}

/** True when the body is a plain object (not an array/null). */
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Required non-empty string with a length ceiling (422 on violation). */
function requireString(value: unknown, field: string, max: number): string {
  if (typeof value !== "string" || value.trim() === "") throw new AcademicError(422, field + " 不能为空");
  const trimmed = value.trim();
  if (trimmed.length > max) throw new AcademicError(422, field + " 过长（上限 " + max + " 字符）");
  return trimmed;
}

/** Optional trimmed string; empty/null/undefined become undefined. */
function optionalString(value: unknown, field: string, max: number): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") throw new AcademicError(422, field + " 必须是字符串");
  const trimmed = value.trim();
  if (trimmed.length > max) throw new AcademicError(422, field + " 过长（上限 " + max + " 字符）");
  return trimmed === "" ? undefined : trimmed;
}

/** Parses one figure/table kind. */
function parseFigureKind(value: unknown): ResearchFigureKind {
  if (typeof value !== "string" || !(RESEARCH_FIGURE_KINDS as readonly string[]).includes(value)) {
    throw new AcademicError(422, "kind 必须是 " + RESEARCH_FIGURE_KINDS.join(" / "));
  }
  return value as ResearchFigureKind;
}

/** Parses the free-form figure source object (all fields optional strings). */
function parseFigureSource(value: unknown): ResearchFigureSource | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isObject(value)) throw new AcademicError(422, "source 必须是对象");
  const source: ResearchFigureSource = {};
  const runId = optionalString(value.runId, "source.runId", 200);
  if (runId !== undefined) source.runId = runId;
  const datasetId = optionalString(value.datasetId, "source.datasetId", 200);
  if (datasetId !== undefined) source.datasetId = datasetId;
  const fileUrl = optionalString(value.fileUrl, "source.fileUrl", 2000);
  if (fileUrl !== undefined) source.fileUrl = fileUrl;
  const imageUrl = optionalString(value.imageUrl, "source.imageUrl", 2000);
  if (imageUrl !== undefined) source.imageUrl = imageUrl;
  const snippet = optionalString(value.snippet, "source.snippet", MAX_SOURCE_FIELD);
  if (snippet !== undefined) source.snippet = snippet;
  const svg = optionalString(value.svg, "source.svg", MAX_SOURCE_FIELD);
  if (svg !== undefined) source.svg = svg;
  if (Object.keys(source).length === 0) throw new AcademicError(422, "source 至少包含一个字段（runId/datasetId/fileUrl/imageUrl/snippet/svg）");
  return source;
}

/** Parses POST body of a figure create (projectId/documentId fixed by the route). */
function parseFigureInput(body: unknown, projectId: string, documentId: string | undefined): ResearchFigureInput {
  if (!isObject(body)) throw new AcademicError(422, "请求体必须是对象");
  const kind = parseFigureKind(body.kind);
  const key = requireString(body.key, "key", 64);
  if (!FIGURE_KEY_PATTERN.test(key)) {
    throw new AcademicError(422, "key 只能包含字母、数字、_ . : -（且以字母或数字开头，最多 64 字符）");
  }
  const title = requireString(body.title, "title", MAX_FIGURE_TITLE);
  const caption = optionalString(body.caption, "caption", MAX_FIGURE_CAPTION);
  const source = parseFigureSource(body.source);
  let order: number | undefined;
  if (body.order !== undefined && body.order !== null) {
    if (typeof body.order !== "number" || !Number.isFinite(body.order)) {
      throw new AcademicError(422, "order 必须是数字");
    }
    order = Math.floor(body.order);
  }
  const input: ResearchFigureInput = { projectId, kind, key, title };
  if (caption !== undefined) input.caption = caption;
  if (source !== undefined) input.source = source;
  if (order !== undefined) input.order = order;
  if (documentId !== undefined) input.documentId = documentId;
  return input;
}

/** Parses PATCH body of a figure (only editable fields are accepted). */
function parseFigurePatch(body: unknown): ResearchFigurePatch {
  if (!isObject(body)) throw new AcademicError(422, "请求体必须是对象");
  const patch: ResearchFigurePatch = {};
  if (body.title !== undefined) patch.title = requireString(body.title, "title", MAX_FIGURE_TITLE);
  if (body.caption !== undefined) {
    const caption = optionalString(body.caption, "caption", MAX_FIGURE_CAPTION);
    patch.caption = caption ?? "";
  }
  if (body.label !== undefined) {
    const label = optionalString(body.label, "label", 80);
    patch.label = label ?? "";
  }
  if (body.source !== undefined) patch.source = parseFigureSource(body.source);
  if (body.order !== undefined) {
    if (body.order === null) {
      // keep current order; explicit null is a no-op rather than an error
    } else if (typeof body.order !== "number" || !Number.isFinite(body.order)) {
      throw new AcademicError(422, "order 必须是数字");
    } else {
      patch.order = Math.floor(body.order);
    }
  }
  if (body.documentId !== undefined) {
    if (body.documentId === null) patch.documentId = null;
    else patch.documentId = requireString(body.documentId, "documentId", 200);
  }
  if (Object.keys(patch).length === 0) throw new AcademicError(422, "没有可更新的字段");
  return patch;
}

/** Clamps the optional wordsPerPage override for compliance estimates. */
function parseWordsPerPage(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 100 || number > 5000) return undefined;
  return Math.floor(number);
}

/** Parses the optional structured requirements override (loose validation: numbers/booleans/arrays). */
function parseRequirementsOverride(value: unknown): VenueRequirementsStructured | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isObject(value)) throw new AcademicError(422, "requirements 必须是对象");
  return value as unknown as VenueRequirementsStructured;
}

/** Parses POST /language-check options (all optional). */
function parseLanguageOptions(body: unknown): LanguageCheckOptions {
  if (body === undefined || body === null || !isObject(body)) return {};
  const options: LanguageCheckOptions = {};
  if (body.language !== undefined) {
    if (body.language !== "zh" && body.language !== "en") throw new AcademicError(422, "language 必须是 zh / en");
    options.language = body.language;
  }
  if (body.similarity !== undefined) {
    if (typeof body.similarity !== "boolean") throw new AcademicError(422, "similarity 必须是 boolean");
    options.similarity = body.similarity;
  }
  if (body.topN !== undefined) {
    const topN = Number(body.topN);
    if (!Number.isInteger(topN) || topN < 1 || topN > 20) throw new AcademicError(422, "topN 必须是 1-20 的整数");
    options.topN = topN;
  }
  if (body.minSimilarity !== undefined) {
    const min = Number(body.minSimilarity);
    if (!Number.isFinite(min) || min < 0 || min > 1) throw new AcademicError(422, "minSimilarity 必须是 0-1");
    options.minSimilarity = min;
  }
  if (body.ngramSize !== undefined) {
    const size = Number(body.ngramSize);
    if (!Number.isInteger(size) || size < 2 || size > 8) throw new AcademicError(422, "ngramSize 必须是 2-8 的整数");
    options.ngramSize = size;
  }
  return options;
}

/**
 * Registers the writing-delivery surface. The caller decides which optional
 * services exist; a missing one answers 503 with a readable detail instead of
 * letting the endpoint 404.
 */
export function registerAcademicWritingRoutes(app: FastifyInstance, deps: AcademicWritingRouteDeps): void {
  const uidOf = (): string | undefined => {
    const uid = getRequestContext()?.uid;
    return typeof uid === "string" && uid !== "" ? uid : undefined;
  };

  const requireUid = (reply: FastifyReply): string | undefined => {
    const uid = uidOf();
    if (uid === undefined) {
      void reply.status(401).send({ detail: "缺少用户身份（X-Uid）" });
      return undefined;
    }
    return uid;
  };

  /** Maps domain errors onto { status, detail }; everything else is a 500. */
  const mapError = (reply: FastifyReply, err: unknown): FastifyReply => {
    if (err instanceof AcademicError) return reply.status(err.status).send({ detail: err.message });
    throw err;
  };

  const run = async <T>(reply: FastifyReply, handler: () => Promise<T>): Promise<T | FastifyReply> => {
    try {
      return await handler();
    } catch (err) {
      return mapError(reply, err);
    }
  };

  /** Consumes the optional quota kind; absent quota = allowed. */
  const consumeQuota = async (uid: string, kind: "academic_export" | "academic_analysis"): Promise<boolean> =>
    !deps.quota || (await deps.quota.consumeKind(uid, kind));

  /** Resolves the computed number/label of one figure against its project list. */
  const figureViewOf = async (uid: string, projectId: string, figure: ResearchFigure): Promise<FigureView> => {
    const rows = deps.figures ? await deps.figures.list(uid, projectId) : [];
    const view = numberFigures(rows).find((candidate) => candidate.id === figure.id);
    if (view) return view;
    return { ...figure, number: 0, label: figureLabel(figure.kind, 0) };
  };

  // ---- 1) render (markdown/latex + citation table) ------------------------

  app.post("/academic/documents/:documentId/render", async (req, reply) => {
    const uid = requireUid(reply);
    if (!uid) return reply;
    const { documentId } = req.params as { documentId: string };
    const body = isObject(req.body) ? req.body : {};
    const options = {
      ...(typeof body.style === "string" ? { style: body.style } : {}),
      ...(typeof body.template === "string" ? { template: body.template } : {}),
    };
    return run(reply, () => deps.academic.renderDocument(uid, documentId, options));
  });

  // ---- 2) compliance ------------------------------------------------------

  const complianceHandler = async (req: FastifyRequest, reply: FastifyReply): Promise<unknown> => {
    const uid = requireUid(reply);
    if (!uid) return reply;
    if (!deps.compliance) return reply.status(503).send({ detail: "合规检查服务未启用" });
    const { documentId } = req.params as { documentId: string };
    const body = isObject(req.body) ? req.body : {};
    const query = isObject(req.query) ? (req.query as Record<string, unknown>) : {};
    const requirements = parseRequirementsOverride(body.requirements);
    const wordsPerPage = parseWordsPerPage(body.wordsPerPage ?? query.wordsPerPage);
    return run(reply, () =>
      deps.compliance!.check(uid, documentId, {
        ...(requirements !== undefined ? { requirements } : {}),
        ...(wordsPerPage !== undefined ? { wordsPerPage } : {}),
      }),
    );
  };

  app.get("/academic/documents/:documentId/compliance", complianceHandler);
  app.post("/academic/documents/:documentId/compliance", complianceHandler);

  // ---- 3) simulated peer review ------------------------------------------

  app.post("/academic/documents/:documentId/review-simulation", async (req, reply) => {
    const uid = requireUid(reply);
    if (!uid) return reply;
    if (!deps.reviewerSimulation) return reply.status(503).send({ detail: "模拟审稿服务未启用" });
    if (!(await consumeQuota(uid, "academic_analysis"))) {
      return reply.status(429).send({ detail: "今日学术分析次数已用完，请明天再试或升级会员。" });
    }
    const { documentId } = req.params as { documentId: string };
    return run(reply, () => deps.reviewerSimulation!.simulate(uid, documentId));
  });

  // ---- 4) language check --------------------------------------------------

  app.post("/academic/documents/:documentId/language-check", async (req, reply) => {
    const uid = requireUid(reply);
    if (!uid) return reply;
    if (!deps.languageCheck) return reply.status(503).send({ detail: "语言检查服务未启用" });
    const { documentId } = req.params as { documentId: string };
    const options = parseLanguageOptions(req.body);
    return run(reply, async () => {
      const report = await deps.languageCheck!.check(uid, documentId, options);
      return { report };
    });
  });

  // ---- 5) PDF export (docx -> pdf) ---------------------------------------

  app.get("/academic/documents/:documentId/export/pdf", async (req, reply) => {
    const uid = requireUid(reply);
    if (!uid) return reply;
    if (!deps.manuscriptDocx) {
      return reply.status(503).send({ detail: "Word 导出服务未启用（云盘未配置），无法生成 PDF" });
    }
    if (!deps.pdfExport) return reply.status(503).send({ detail: "PDF 导出未启用：未装配文档渲染器。" });
    const { documentId } = req.params as { documentId: string };
    const query = isObject(req.query) ? (req.query as Record<string, unknown>) : {};
    const force = query.force === "true" || query.force === "1" || query.force === true;
    if (!(await consumeQuota(uid, "academic_export"))) {
      return reply.status(429).send({ detail: "今日导出次数已用完，请明天再试或升级会员。" });
    }
    try {
      const docx = await deps.manuscriptDocx.exportDocxBuffer(uid, documentId, { force });
      const pdf = await deps.pdfExport.convertDocx({ fileName: docx.fileName, bytes: docx.buffer });
      return reply
        .header("Content-Disposition", pdfContentDisposition(docx.title))
        .type("application/pdf")
        .send(Buffer.from(pdf.bytes));
    } catch (err) {
      return mapError(reply, err);
    }
  });

  // ---- 6) figures/tables CRUD --------------------------------------------

  app.get("/academic/projects/:projectId/figures", async (req, reply) => {
    const uid = requireUid(reply);
    if (!uid) return reply;
    if (!deps.figures) return reply.status(503).send({ detail: "图表服务未启用" });
    const { projectId } = req.params as { projectId: string };
    const query = isObject(req.query) ? (req.query as Record<string, unknown>) : {};
    const documentId = optionalString(query.documentId, "documentId", 200);
    return run(reply, async () => {
      await deps.academic.getProject(uid, projectId);
      const rows = await deps.figures!.list(uid, projectId, documentId);
      return { figures: numberFigures(rows) };
    });
  });

  app.post("/academic/projects/:projectId/figures", async (req, reply) => {
    const uid = requireUid(reply);
    if (!uid) return reply;
    if (!deps.figures) return reply.status(503).send({ detail: "图表服务未启用" });
    const { projectId } = req.params as { projectId: string };
    const body = isObject(req.body) ? req.body : {};
    const documentId = optionalString(body.documentId, "documentId", 200);
    return run(reply, async () => {
      await deps.academic.getProject(uid, projectId);
      if (documentId !== undefined) {
        const document = await deps.academic.getDocument(uid, documentId);
        if (document.document.projectId !== projectId) {
          throw new AcademicError(422, "documentId 不属于该项目");
        }
      }
      const input = parseFigureInput(req.body, projectId, documentId);
      const created = await deps.figures!.create(uid, input);
      return { figure: await figureViewOf(uid, projectId, created) };
    });
  });

  app.get("/academic/documents/:documentId/figures", async (req, reply) => {
    const uid = requireUid(reply);
    if (!uid) return reply;
    if (!deps.figures) return reply.status(503).send({ detail: "图表服务未启用" });
    const { documentId } = req.params as { documentId: string };
    return run(reply, async () => {
      const { document } = await deps.academic.getDocument(uid, documentId);
      const rows = await deps.figures!.list(uid, document.projectId);
      // Project-wide numbering (same as render/export), but only this document's rows are listed.
      const own = numberFigures(rows).filter((figure) => figure.documentId === document.id);
      return { documentId, figures: own };
    });
  });

  app.post("/academic/documents/:documentId/figures", async (req, reply) => {
    const uid = requireUid(reply);
    if (!uid) return reply;
    if (!deps.figures) return reply.status(503).send({ detail: "图表服务未启用" });
    const { documentId } = req.params as { documentId: string };
    return run(reply, async () => {
      const { document } = await deps.academic.getDocument(uid, documentId);
      const input = parseFigureInput(req.body, document.projectId, document.id);
      const created = await deps.figures!.create(uid, input);
      return { figure: await figureViewOf(uid, document.projectId, created) };
    });
  });

  app.patch("/academic/figures/:figId", async (req, reply) => {
    const uid = requireUid(reply);
    if (!uid) return reply;
    if (!deps.figures) return reply.status(503).send({ detail: "图表服务未启用" });
    const { figId } = req.params as { figId: string };
    return run(reply, async () => {
      const existing = await deps.figures!.get(uid, figId);
      if (!existing) throw new AcademicError(404, "图表不存在或无权访问");
      const patch = parseFigurePatch(req.body);
      const updated = await deps.figures!.update(uid, figId, patch);
      if (!updated) throw new AcademicError(404, "图表不存在或无权访问");
      return { figure: await figureViewOf(uid, updated.projectId, updated) };
    });
  });

  app.delete("/academic/figures/:figId", async (req, reply) => {
    const uid = requireUid(reply);
    if (!uid) return reply;
    if (!deps.figures) return reply.status(503).send({ detail: "图表服务未启用" });
    const { figId } = req.params as { figId: string };
    return run(reply, async () => {
      const deleted = await deps.figures!.remove(uid, figId);
      if (!deleted) throw new AcademicError(404, "图表不存在或无权访问");
      return { deleted: true, id: figId };
    });
  });
}
