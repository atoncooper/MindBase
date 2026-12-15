import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { LoadedRagEvalConfig } from "./config.js";
import { runWithConcurrency, type TaskResult } from "./concurrency.js";
import { loadGoldenCases, maxCutoff } from "./dataset.js";
import { createEvalGenerator } from "./generation.js";
import { createProgressReporter, formatDuration, logEval } from "./log.js";
import { pointCoverage } from "./text-metrics.js";
import { appendRecordedCase, finalizeRecordings, prepareRecordingsForResume } from "./recordings.js";
import {
  DEFAULT_EVAL_UID,
  assertEvalUid,
  errMessage,
  openEvalRagRuntime,
  withRerankEnabled,
  type EvalRagRuntime,
} from "./rag-runtime.js";
import type { Document } from "../../../src/rag/types.js";
import type { GoldenCase, RecordedCase, RecordedDoc } from "./types.js";

/**
 * live 检索录制：按「金标 case x 检索变体」调用 RAGService.search。
 *
 * 工业约束：
 * - 每个 case 完成后立即 append 到 <recordingsDir>/<variant>.jsonl（崩溃不丢已完成数据）；
 * - 变体结束按金标顺序原子重写一次；
 * - <variant>.meta.json 记录配置指纹，重启时指纹一致才断点续录；
 * - 失败/损坏记录会被剔除重跑，旧配置回放自动归档为 .stale-*；
 * - 进度按 15 秒/2% 心跳输出，同时写 reports/record.log。
 */

/** 回放里保存的正文截断长度（人工排查用；指标不依赖）。 */
const TEXT_PREVIEW_CHARS = 400;

export interface RetrieveRecordingsOptions {
  config: LoadedRagEvalConfig;
  /** 不传则从 dataset 加载 */
  cases?: GoldenCase[];
  /** 只跑指定变体 id；不传则跑 config.retrieval.variants 全部 */
  variants?: string[];
  /** 评估专用 uid；缺省 DEFAULT_EVAL_UID */
  uid?: string;
  /** 评估向量表；缺省 <生产表>_eval */
  table?: string;
  /** false = 只返回结果不写回放文件（调试用） */
  write?: boolean;
  /** 默认 true = 断点续录；false = 强制归档旧回放并重跑 */
  resume?: boolean;
  /** 测试/自定义注入：只使用 rag.search 与 close，不连 PostgreSQL */
  runtime?: Pick<EvalRagRuntime, "rag" | "close">;
}

export interface RetrieveRecordingsResult {
  variant: string;
  cases: number;
  failed: number;
  /** 生成失败数（generation.enabled=true 但 answerError 非空）。 */
  generationErrors?: number;
  /** 复用已有回放数（断点续录） */
  resumed?: number;
  /** 本次新录制数 */
  newlyRecorded?: number;
  /** 本次丢弃的损坏行数 */
  corruptLines?: number;
  /** 本次被剔除重跑的失败记录数 */
  retriedErrors?: number;
  /** 旧回放归档路径（配置变化/强制重跑时） */
  archivedPath?: string;
  /** 回放文件路径；write=false 时为 null */
  path: string | null;
}

interface SearchValue {
  outcome: { documents: Document[]; degraded?: boolean };
  durationMs: number;
  generationMs?: number;
  contextChars: number;
  contextRecall?: number;
  answer?: string;
  answerError?: string;
  promptTokens?: number;
  completionTokens?: number;
}

/** 把检索结果裁成回放记录（正文截断，保留排序与分数）。 */
function toRecordedDoc(doc: Document): RecordedDoc {
  return {
    chunkId: doc.metadata.chunkId ?? "",
    uploadUuid: doc.metadata.uploadUuid,
    title: doc.metadata.title,
    sectionTitle: doc.metadata.sectionTitle,
    contentType: doc.metadata.contentType,
    score: doc.score,
    rerankScore: doc.rerankScore,
    text: doc.text.slice(0, TEXT_PREVIEW_CHARS),
  };
}

/** 录制日志：stderr + reports/record.log（追加，长跑可排查）。 */
function createRecordLogger(config: LoadedRagEvalConfig): (message: string) => void {
  const logPath = join(config.report.dir, "record.log");
  return (message: string): void => {
    logEval(message);
    try {
      mkdirSync(dirname(logPath), { recursive: true });
      appendFileSync(logPath, "[" + new Date().toISOString() + "] " + message + "\n", "utf8");
    } catch {
      // 日志落盘失败不应中断评测；stderr 已输出
    }
  };
}

function errorRecord(item: GoldenCase, message: string, durationMs?: number): RecordedCase {
  return {
    caseId: item.id,
    query: item.query,
    documents: [],
    error: message,
    ...(durationMs !== undefined ? { durationMs } : {}),
  };
}

/** 由并发结果构造回放记录（成功/超时/降级都落一条，便于离线统计）。 */
function buildRecordedCase(item: GoldenCase, result: TaskResult<SearchValue>): RecordedCase {
  if (result.error !== null || result.value === null) {
    return errorRecord(item, errMessage(result.error), result.durationMs);
  }
  const value = result.value;
  if (value.outcome.degraded) {
    return errorRecord(item, "检索降级：向量库/查询向量不可用，本次录制无效", value.durationMs);
  }
  return {
    caseId: item.id,
    query: item.query,
    documents: value.outcome.documents.map(toRecordedDoc),
    durationMs: value.durationMs,
    ...(value.generationMs !== undefined ? { generationMs: value.generationMs } : {}),
    contextChars: value.contextChars,
    ...(value.contextRecall !== undefined ? { contextRecall: value.contextRecall } : {}),
    ...(value.answer !== undefined ? { answer: value.answer } : {}),
    ...(value.answerError !== undefined ? { answerError: value.answerError } : {}),
    ...(value.promptTokens !== undefined ? { promptTokens: value.promptTokens } : {}),
    ...(value.completionTokens !== undefined ? { completionTokens: value.completionTokens } : {}),
  };
}

export async function retrieveRecordings(
  options: RetrieveRecordingsOptions,
): Promise<RetrieveRecordingsResult[]> {
  const { config } = options;
  if (config.run.mode !== "live") {
    throw new Error(
      "retrieveRecordings 需要 run.mode=live；离线回放请直接读 recordings/ 文件。当前 mode=" + config.run.mode,
    );
  }

  const uid = assertEvalUid(options.uid ?? DEFAULT_EVAL_UID);
  const cases = options.cases ?? loadGoldenCases(config);
  if (cases.length === 0) {
    throw new Error("金标集为空，无法录制检索结果");
  }

  const wanted = options.variants;
  const variants = wanted
    ? config.retrieval.variants.filter((variant) => wanted.includes(variant.id))
    : config.retrieval.variants;
  if (variants.length === 0) {
    throw new Error("没有匹配的检索变体：" + (wanted ? wanted.join(", ") : "(配置为空)"));
  }
  if (wanted) {
    const missing = wanted.filter((id) => !variants.some((variant) => variant.id === id));
    if (missing.length > 0) {
      throw new Error("配置里不存在的检索变体：" + missing.join(", "));
    }
  }

  const recordLog = createRecordLogger(config);
  const k = maxCutoff(config);
  const runtime = options.runtime ?? await openEvalRagRuntime({
    table: options.table,
    embedding: config.embedding,
    postgres: config.storage,
  });
  const generator = config.generation.enabled ? createEvalGenerator(config.generation) : null;
  recordLog(
    "生成评测：" + (generator
      ? "开启 model=" + config.generation.model + " endpoint=" +
        (config.generation.baseUrl ?? "(AI 网关)") + " maxContextChars=" + config.generation.maxContextChars
      : "关闭（只记录检索上下文）"),
  );
  const results: RetrieveRecordingsResult[] = [];
  const concurrency = Math.max(1, Math.trunc(config.run.concurrency) || 1);
  const poolMax = config.storage?.poolMax ?? 0;
  if (poolMax > 0 && concurrency > poolMax) {
    recordLog("警告：run.concurrency=" + concurrency + " 大于 storage.poolMax=" + poolMax + "，数据库连接会排队");
  }

  try {
    for (const variant of variants) {
      if (variant.hybrid) {
        throw new Error(
          "变体 " + variant.id +
            " 要求 hybrid 检索：检索录制的 dense/lexical 融合由部署配置统一控制，录制器不按变体切换词法路",
        );
      }

      const writeRecordings = options.write !== false;
      const resumeState = writeRecordings
        ? prepareRecordingsForResume(config, variant.id, { force: options.resume === false })
        : null;
      if (resumeState?.archivedPath) {
        recordLog(
          "旧回放配置不兼容/强制重跑，已归档：variant=" + variant.id + " path=" + resumeState.archivedPath,
        );
      }
      if (resumeState && !resumeState.fresh) {
        recordLog(
          "断点续录：variant=" + variant.id +
            " 已复用=" + resumeState.reusable.length +
            " 损坏行=" + resumeState.corruptLines +
            " 重跑失败=" + resumeState.retriedErrors,
        );
      }

      const existingById = new Map(resumeState?.reusable.map((item) => [item.caseId, item]) ?? []);
      const pendingCases = cases.filter((item) => !existingById.has(item.id));
      recordLog(
        "检索录制开始：variant=" + variant.id +
          " cases=" + cases.length +
          " 待跑=" + pendingCases.length +
          " concurrency=" + concurrency +
          " timeoutMs=" + config.run.timeoutMs,
      );

      const startedAt = Date.now();
      const recorded = new Array<RecordedCase | undefined>(pendingCases.length);
      let appendFailures = 0;
      let generationErrors = 0;
      let slowWarnings = 0;
      const progress = createProgressReporter("variant=" + variant.id, pendingCases.length, startedAt, {
        log: recordLog,
        intervalMs: 15000,
        percentStep: 0.02,
      });

      if (pendingCases.length > 0) {
        await withRerankEnabled(variant.rerank, async () => {
          await runWithConcurrency(
            pendingCases,
            async (item) => {
              const searchStartedAt = Date.now();
              const outcome = await runtime.rag.search(item.query, k, {
                uid,
                ...(item.uploadUuids && item.uploadUuids.length > 0
                  ? { uploadUuids: item.uploadUuids }
                  : {}),
              });
              const searchMs = Date.now() - searchStartedAt;
              const contextText = outcome.documents.map((doc) => doc.text).join("\n");
              const contextChars = contextText.length;
              const expectedPoints = item.expectedAnswerPoints ?? [];
              const contextRecall = expectedPoints.length > 0
                ? pointCoverage(expectedPoints, contextText)
                : undefined;

              let answerData: {
                answer?: string;
                answerError?: string;
                promptTokens?: number;
                completionTokens?: number;
              } = {};
              let generationMs: number | undefined;
              if (generator !== null) {
                const generationStartedAt = Date.now();
                try {
                  const generated = await generator.generate({
                    query: item.query,
                    documents: outcome.documents,
                    answerable: item.answerable ?? true,
                  });
                  answerData = {
                    answer: generated.answer,
                    ...(generated.promptTokens !== undefined ? { promptTokens: generated.promptTokens } : {}),
                    ...(generated.completionTokens !== undefined
                      ? { completionTokens: generated.completionTokens }
                      : {}),
                  };
                } catch (err) {
                  // 生成失败不影响检索录制；答案错误记录在回放里，指标单独统计
                  answerData = { answerError: errMessage(err) };
                } finally {
                  generationMs = Date.now() - generationStartedAt;
                }
              }
              return {
                outcome,
                durationMs: searchMs,
                ...(generationMs !== undefined ? { generationMs } : {}),
                contextChars,
                ...(contextRecall !== undefined ? { contextRecall } : {}),
                ...answerData,
              } satisfies SearchValue;
            },
            {
              concurrency,
              timeoutMs: config.run.timeoutMs,
              timeoutMessage: "检索超时",
              onTaskDone: (done, _total, failed, result) => {
                const item = pendingCases[result.index] as GoldenCase;
                const record = buildRecordedCase(item, result as TaskResult<SearchValue>);
                recorded[result.index] = record;
                if (writeRecordings) {
                  try {
                    appendRecordedCase(config, variant.id, record);
                  } catch (err) {
                    appendFailures += 1;
                    recordLog(
                      "警告：追加回放失败 variant=" + variant.id + " case=" + item.id +
                        " err=" + errMessage(err),
                    );
                  }
                }
                if (record.answerError !== undefined) generationErrors += 1;
                if (record.error !== undefined) {
                  recordLog(
                    "case 失败：variant=" + variant.id + " case=" + item.id + " err=" + record.error,
                  );
                } else if (
                  slowWarnings < 5 &&
                  config.run.timeoutMs > 0 &&
                  record.durationMs !== undefined &&
                  record.durationMs >= config.run.timeoutMs * 0.8
                ) {
                  slowWarnings += 1;
                  recordLog(
                    "慢查询：variant=" + variant.id + " case=" + item.id +
                      " durationMs=" + record.durationMs + "（接近超时 " + config.run.timeoutMs + "ms）",
                  );
                }
                progress(done, failed, "case=" + item.id);
              },
            },
          );
        });
      } else {
        recordLog("没有待跑 case，直接整理回放：variant=" + variant.id);
      }

      const freshRecords = recorded.filter((item): item is RecordedCase => item !== undefined);
      const allById = new Map<string, RecordedCase>();
      for (const item of resumeState?.reusable ?? []) allById.set(item.caseId, item);
      for (const item of freshRecords) allById.set(item.caseId, item);
      const casesRecorded = cases.map((item, index) => {
        const record = allById.get(item.id);
        if (record !== undefined) return record;
        return {
          caseId: item.id,
          query: item.query,
          documents: [],
          error: "录制结果缺失（内部错误）",
        } satisfies RecordedCase;
      });

      const path = writeRecordings ? finalizeRecordings(config, variant.id, casesRecorded) : null;
      if (appendFailures > 0) {
        recordLog("警告：本次有 " + appendFailures + " 条 case 追加回放失败，最终已尝试原子重写");
      }
      const failed = casesRecorded.filter((item) => item.error !== undefined).length;
      const totalGenerationErrors = casesRecorded.filter((item) => item.answerError !== undefined).length;
      const searchDurations = freshRecords
        .map((item) => item.durationMs)
        .filter((value): value is number => value !== undefined);
      const generationDurations = freshRecords
        .map((item) => item.generationMs)
        .filter((value): value is number => value !== undefined);
      const avg = (values: number[]): number =>
        values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;
      recordLog(
        "检索录制完成：variant=" + variant.id +
          " cases=" + casesRecorded.length +
          " 新增=" + freshRecords.length +
          " 复用=" + (resumeState?.reusable.length ?? 0) +
          " failed=" + failed +
          (generator !== null ? " 生成失败=" + totalGenerationErrors : "") +
          " 平均检索=" + avg(searchDurations).toFixed(0) + "ms" +
          (generationDurations.length > 0 ? " 平均生成=" + avg(generationDurations).toFixed(0) + "ms" : "") +
          " 用时 " + formatDuration(Date.now() - startedAt) +
          (path ? " path=" + path : ""),
      );
      results.push({
        variant: variant.id,
        cases: casesRecorded.length,
        failed,
        ...(generator !== null ? { generationErrors: totalGenerationErrors } : {}),
        ...(resumeState ? { resumed: resumeState.reusable.length } : {}),
        newlyRecorded: freshRecords.length,
        ...(resumeState && resumeState.corruptLines > 0 ? { corruptLines: resumeState.corruptLines } : {}),
        ...(resumeState && resumeState.retriedErrors > 0 ? { retriedErrors: resumeState.retriedErrors } : {}),
        ...(resumeState?.archivedPath ? { archivedPath: resumeState.archivedPath } : {}),
        path,
      });
    }
  } finally {
    await runtime.close();
  }

  return results;
}
