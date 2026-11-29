/**
 * Math / 3D intent detection for conditional prompt injection.
 *
 * The dedicated math playbook (prompts/render/math.md) is large and only useful
 * for math turns; injecting it into every chat (recipes, note saving, video
 * summaries) wastes prompt budget and dilutes instructions. Keep this heuristic
 * intentionally broad: false positives only add guidance, false negatives lose
 * the playbook, so prefer matching when unsure.
 */
const MATH_KEYWORDS =
  /(数学|算术|微积分|计算题|方程|方程组|不等式|函数|导数|求导|微分|积分|极限|级数|收敛|证明|定理|几何|三角|解析几何|线性代数|矩阵|行列式|特征值|特征向量|向量|概率|期望|方差|分布|统计题|微分方程|偏微分|拉格朗日|泰勒|傅里叶|洛必达|数论|素数|组合数学|排列组合|数学建模|建模题|优化问题|最值)/i;

const MATH_SYMBOLS =
  /(\$[^$]{1,200}\$|\\frac|\\sqrt|\\sum|\\int|\\lim|\\theta|\\alpha|\\beta|∑|∫|√|π|≤|≥|≈|≠|∞|lim\s*\(|sin\s*\(|cos\s*\(|tan\s*\(|log\s*\(|ln\s*\(|sqrt\s*\()/i;

const THREE_D_KEYWORDS =
  /(三维|3D|three\.?js|曲面|空间曲线|空间向量|向量场|点云|旋转体|立体几何|球面|抛物面|鞍面|螺旋线)/i;

/** True when the user turn likely needs the dedicated math playbook. */
export function isMathIntent(query: string | undefined | null): boolean {
  const q = (query ?? "").trim();
  if (!q) return false;
  return MATH_KEYWORDS.test(q) || MATH_SYMBOLS.test(q) || isThreeDIntent(q);
}

/** True when the answer may need the 3D rendering playbook. */
export function isThreeDIntent(query: string | undefined | null): boolean {
  const q = (query ?? "").trim();
  if (!q) return false;
  return THREE_D_KEYWORDS.test(q);
}
