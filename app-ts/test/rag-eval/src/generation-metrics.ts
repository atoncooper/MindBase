import { containsAnyKeyword, bigramF1, pointCoverage, rougeL } from "./text-metrics.js";
import { isRefusalAnswer } from "./generation.js";
import type { RagEvalGenerationResult } from "./types.js";

/**
 * 生成质量/拒答/上下文覆盖指标（离线，纯函数）。
 *
 * 只在回放里存在 answer 或 contextRecall 时才有数据；generation.enabled=false
 * 时 answer 为空，本模块只输出 contextRecall（如果录制时计算了）。
 */

export interface RagEvalGenerationSummary {
  variant: string;
  cases: number;
  answered: number;
  /** 生成失败（answerError）数量。 */
  generationErrors: number;
  /** 答案与参考答案的 bigram F1（仅 answerable 且有参考答案）。 */
  answerF1: number | null;
  /** 字符级 ROUGE-L（仅 answerable 且有参考答案）。 */
  answerRougeL: number | null;
  /** 答案对 expectedAnswerPoints 的覆盖率。 */
  answerPointCoverage: number | null;
  /** 检索上下文对 expectedAnswerPoints 的覆盖率（录制时计算）。 */
  contextRecall: number | null;
  /** 无禁止词比例（negativeKeywords 命中则 0；越高越好）。 */
  negativeKeywordFree: number | null;
  /** 负例（answerable=false）正确拒答率。 */
  refusalAccuracy: number | null;
  /** 可回答 case 的误拒答率（越低越好）。 */
  falseRefusalRate: number | null;
}

const ANSWERABLE_DEFAULT = true;

function meanOrNull(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function referenceFor(item: RagEvalGenerationResult): string {
  if (item.referenceAnswer && item.referenceAnswer.trim().length > 0) return item.referenceAnswer;
  return (item.expectedAnswerPoints ?? []).join("；");
}

/** 按变体汇总生成质量/拒答/上下文指标。 */
export function computeGenerationSummaries(
  results: readonly RagEvalGenerationResult[],
): RagEvalGenerationSummary[] {
  const byVariant = new Map<string, RagEvalGenerationResult[]>();
  for (const item of results) {
    const bucket = byVariant.get(item.variant);
    if (bucket) bucket.push(item);
    else byVariant.set(item.variant, [item]);
  }

  const summaries: RagEvalGenerationSummary[] = [];
  for (const [variant, items] of byVariant) {
    const answeredItems = items.filter((item) => typeof item.answer === "string" && item.answer.length > 0);
    const answerableItems = answeredItems.filter((item) => (item.answerable ?? ANSWERABLE_DEFAULT) !== false);
    const negativeItems = answeredItems.filter((item) => (item.answerable ?? ANSWERABLE_DEFAULT) === false);

    const f1Values: number[] = [];
    const rougeValues: number[] = [];
    const pointCoverageValues: number[] = [];
    for (const item of answerableItems) {
      const reference = referenceFor(item);
      if (reference.trim().length > 0) {
        f1Values.push(bigramF1(item.answer as string, reference));
        rougeValues.push(rougeL(item.answer as string, reference));
      }
      if ((item.expectedAnswerPoints?.length ?? 0) > 0) {
        pointCoverageValues.push(pointCoverage(item.expectedAnswerPoints, item.answer as string));
      }
    }

    const contextRecallValues = items
      .map((item) => item.contextRecall)
      .filter((value): value is number => typeof value === "number");

    const keywordValues = answeredItems
      .filter((item) => (item.negativeKeywords?.length ?? 0) > 0)
      .map((item) => (containsAnyKeyword(item.answer as string, item.negativeKeywords as string[]) ? 0 : 1));

    const refusalValues = negativeItems.map((item) => (isRefusalAnswer(item.answer as string) ? 1 : 0));
    const falseRefusalValues = answerableItems.map((item) => (isRefusalAnswer(item.answer as string) ? 1 : 0));

    summaries.push({
      variant,
      cases: items.length,
      answered: answeredItems.length,
      generationErrors: items.filter((item) => item.answerError !== undefined).length,
      answerF1: meanOrNull(f1Values),
      answerRougeL: meanOrNull(rougeValues),
      answerPointCoverage: meanOrNull(pointCoverageValues),
      contextRecall: meanOrNull(contextRecallValues),
      negativeKeywordFree: meanOrNull(keywordValues),
      refusalAccuracy: meanOrNull(refusalValues),
      falseRefusalRate: meanOrNull(falseRefusalValues),
    });
  }
  return summaries;
}
