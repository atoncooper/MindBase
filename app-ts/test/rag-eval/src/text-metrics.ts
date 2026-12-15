/**
 * 文本匹配工具（答案质量/上下文覆盖）：中文友好，无需分词依赖。
 *
 * 统一先做 normalize（小写、去空白与标点），再按字符 unigram/bigram 计算；
 * 对中文与英文混合文本都可用，结果确定性、零外部依赖。
 */

/** 归一化：保留字母/数字/汉字，其它（空白、标点、符号）全部去掉。 */
export function normalizeText(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

/** 字符 bigram 列表（重复保留，用于多集合 F1）。 */
export function charBigrams(text: string): string[] {
  const normalized = normalizeText(text);
  if (normalized.length < 2) return normalized.length === 1 ? [normalized] : [];
  const grams: string[] = [];
  for (let i = 0; i < normalized.length - 1; i += 1) {
    grams.push(normalized.slice(i, i + 2));
  }
  return grams;
}

/** bigram 多重集合 F1（prediction 与 reference 的 token 级 F1）。 */
export function bigramF1(prediction: string, reference: string): number {
  const pred = charBigrams(prediction);
  const ref = charBigrams(reference);
  if (pred.length === 0 || ref.length === 0) return 0;
  const counts = new Map<string, number>();
  for (const gram of ref) counts.set(gram, (counts.get(gram) ?? 0) + 1);
  let overlap = 0;
  for (const gram of pred) {
    const remaining = counts.get(gram) ?? 0;
    if (remaining > 0) {
      overlap += 1;
      counts.set(gram, remaining - 1);
    }
  }
  if (overlap === 0) return 0;
  const precision = overlap / pred.length;
  const recall = overlap / ref.length;
  return (2 * precision * recall) / (precision + recall);
}

/** 字符级 LCS 长度。 */
function lcsLength(left: string, right: string): number {
  if (left.length === 0 || right.length === 0) return 0;
  const previous = new Array<number>(right.length + 1).fill(0);
  const current = new Array<number>(right.length + 1).fill(0);
  for (let i = 1; i <= left.length; i += 1) {
    for (let j = 1; j <= right.length; j += 1) {
      current[j] = left[i - 1] === right[j - 1]
        ? (previous[j - 1] as number) + 1
        : Math.max(previous[j] as number, current[j - 1] as number);
    }
    for (let j = 0; j <= right.length; j += 1) previous[j] = current[j] as number;
  }
  return previous[right.length] as number;
}

/** 字符级 ROUGE-L F1。 */
export function rougeL(prediction: string, reference: string): number {
  const pred = normalizeText(prediction);
  const ref = normalizeText(reference);
  if (pred.length === 0 || ref.length === 0) return 0;
  const lcs = lcsLength(pred, ref);
  if (lcs === 0) return 0;
  const precision = lcs / pred.length;
  const recall = lcs / ref.length;
  return (2 * precision * recall) / (precision + recall);
}

/**
 * 要点覆盖率：每个要点在文本中的 bigram 覆盖率（命中 bigram 数 / 要点 bigram 数）
 * ≥ threshold 记为覆盖；返回覆盖比例。
 */
export function pointCoverage(points: readonly string[], text: string, threshold = 0.6): number {
  const valid = points.map((point) => normalizeText(point)).filter((point) => point.length > 0);
  if (valid.length === 0) return 0;
  const textGrams = new Set(charBigrams(text));
  let covered = 0;
  for (const point of valid) {
    const grams = charBigrams(point);
    if (grams.length === 0) continue;
    const hits = grams.filter((gram) => textGrams.has(gram)).length;
    if (hits / grams.length >= threshold) covered += 1;
  }
  return covered / valid.length;
}

/** 文本是否包含任一关键词（不区分大小写/空白）。 */
export function containsAnyKeyword(text: string, keywords: readonly string[]): boolean {
  const normalized = normalizeText(text);
  return keywords.some((keyword) => {
    const key = normalizeText(keyword);
    return key.length > 0 && normalized.includes(key);
  });
}
