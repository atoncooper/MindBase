import { describe, expect, it } from "vitest";
import { isMathIntent, isThreeDIntent } from "../../src/agent/main/math-intent.js";

describe("isMathIntent", () => {
  it("matches Chinese math keywords", () => {
    expect(isMathIntent("帮我求这个积分 ∫x^2 dx")).toBe(true);
    expect(isMathIntent("证明勾股定理")).toBe(true);
    expect(isMathIntent("矩阵 A 的特征值怎么求")).toBe(true);
    expect(isMathIntent("这是一道概率题，求期望")).toBe(true);
    expect(isMathIntent("解方程 2x+3=0")).toBe(true);
  });

  it("matches LaTeX and formula-like input", () => {
    expect(isMathIntent("$\\frac{1}{2} + \\sqrt{3}$")).toBe(true);
    expect(isMathIntent("画出 y=sin(x) 的图像")).toBe(true);
    expect(isMathIntent("求 lim(x->0) (sin x)/x")).toBe(true);
    expect(isMathIntent("矩阵 [[1,2],[3,4]] 的行列式")).toBe(true);
  });

  it("does not hijack ordinary chat", () => {
    expect(isMathIntent("帮我总结这个视频的要点")).toBe(false);
    expect(isMathIntent("写一首关于秋天的诗")).toBe(false);
    expect(isMathIntent("红烧肉怎么做")).toBe(false);
    expect(isMathIntent("推荐几部科幻电影")).toBe(false);
    expect(isMathIntent("")).toBe(false);
    expect(isMathIntent(undefined)).toBe(false);
  });

  it("treats 3D math as math intent", () => {
    expect(isMathIntent("画一个三维曲面 z=x^2+y^2")).toBe(true);
  });
});

describe("isThreeDIntent", () => {
  it("matches spatial / three.js requests", () => {
    expect(isThreeDIntent("用 three.js 展示一个旋转的立方体")).toBe(true);
    expect(isThreeDIntent("画空间曲线 (cos t, sin t, t)")).toBe(true);
    expect(isThreeDIntent("立体几何：球面与圆锥的交线")).toBe(true);
  });

  it("does not match ordinary 2D charts", () => {
    expect(isThreeDIntent("画一个柱状图")).toBe(false);
    expect(isThreeDIntent("帮我写周报")).toBe(false);
  });
});
