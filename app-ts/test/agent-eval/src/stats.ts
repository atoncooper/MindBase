/** 统计工具：分位数 / 确定性 bootstrap（纯函数，可复现）。 */

/** 确定性 PRNG（bootstrap 可复现）。 */
export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 线性插值分位数；空数组返回 0。 */
export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const position = (sorted.length - 1) * Math.min(1, Math.max(0, p));
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  if (lower === upper) return sorted[lower] as number;
  const weight = position - lower;
  return (sorted[lower] as number) * (1 - weight) + (sorted[upper] as number) * weight;
}

/** 通用 bootstrap 均值 CI（确定性种子）；空数组返回 null。 */
export function bootstrapMeanCi(
  values: readonly number[],
  iterations = 1000,
  seed = 20260101,
): { lower: number; upper: number } | null {
  if (values.length === 0) return null;
  const rand = mulberry32(seed);
  const samples: number[] = [];
  for (let i = 0; i < iterations; i += 1) {
    let sum = 0;
    for (let j = 0; j < values.length; j += 1) {
      sum += values[Math.floor(rand() * values.length)] as number;
    }
    samples.push(sum / values.length);
  }
  samples.sort((a, b) => a - b);
  const pick = (q: number): number =>
    samples[Math.min(samples.length - 1, Math.floor(q * samples.length))] ?? 0;
  return { lower: pick(0.025), upper: pick(0.975) };
}

/** taskSuccessRate 的 bootstrap 95% CI（1000 次、固定种子，重跑可复现）。 */
export function bootstrapSuccessRateCi(
  results: readonly { passed: boolean }[],
  iterations = 1000,
  seed = 20260101,
): { lower: number; upper: number } {
  return bootstrapMeanCi(
    results.map((result) => (result.passed ? 1 : 0)),
    iterations,
    seed,
  ) ?? { lower: 0, upper: 0 };
}
