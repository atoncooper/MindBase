/**
 * 统计工具（纯函数）：分位数与 bootstrap 置信区间。
 *
 * 指标是点估计；为判断变化是否真实，报告附带 case 级 bootstrap 95% CI。
 * 使用固定种子（mulberry32）保证同一输入生成相同区间，报告可复现。
 */

export interface MeanConfidenceInterval {
  /** 均值点估计。 */
  mean: number;
  /** 下界（缺省 95%）。 */
  low: number;
  /** 上界。 */
  high: number;
}

/** 线性插值分位数（p ∈ [0,1]）；空数组返回 null。 */
export function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const clamped = Math.min(1, Math.max(0, p));
  const position = (sorted.length - 1) * clamped;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  if (lower === upper) return sorted[lower] as number;
  const weight = position - lower;
  return (sorted[lower] as number) * (1 - weight) + (sorted[upper] as number) * weight;
}

/** 简单均值；空数组返回 null。 */
export function mean(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

/** 32-bit 种子 PRNG（确定性，用于快速可复现 bootstrap）。 */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 字符串 → 32-bit 种子（FNV-1a），保证不同指标使用不同随机序列。 */
export function seedFromString(text: string): number {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

/**
 * case 级 bootstrap 均值置信区间（有放回重采样）。
 * 样本数 <2 或数组为空时返回 null（无统计意义）。
 */
export function bootstrapMeanCI(
  values: readonly number[],
  options: { level?: number; samples?: number; seed?: number } = {},
): MeanConfidenceInterval | null {
  if (values.length < 2) return null;
  const point = mean(values);
  if (point === null) return null;
  const samples = Math.max(100, Math.trunc(options.samples ?? 1000));
  const level = Math.min(0.999, Math.max(0.5, options.level ?? 0.95));
  const random = mulberry32(options.seed ?? 0x12345678);
  const means: number[] = new Array(samples);
  for (let s = 0; s < samples; s += 1) {
    let sum = 0;
    for (let i = 0; i < values.length; i += 1) {
      sum += values[Math.floor(random() * values.length)] as number;
    }
    means[s] = sum / values.length;
  }
  means.sort((a, b) => a - b);
  const alpha = (1 - level) / 2;
  const lowIndex = Math.min(samples - 1, Math.max(0, Math.floor(alpha * samples)));
  const highIndex = Math.min(samples - 1, Math.max(0, Math.ceil((1 - alpha) * samples) - 1));
  return { mean: point, low: means[lowIndex] as number, high: means[highIndex] as number };
}
