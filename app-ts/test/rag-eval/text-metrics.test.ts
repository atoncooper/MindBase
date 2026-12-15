import { describe, expect, it } from "vitest";
import { bigramF1, charBigrams, containsAnyKeyword, normalizeText, pointCoverage, rougeL } from "./src/text-metrics.js";

describe("text-metrics", () => {
  it("normalize/charBigrams 去掉标点空白", () => {
    expect(normalizeText("你好，世界！ABC")).toBe("你好世界abc");
    expect(charBigrams("你好")).toEqual(["你好"]);
  });

  it("bigramF1：完全相同为 1，无交集为 0", () => {
    expect(bigramF1("北京是首都", "北京是首都")).toBeCloseTo(1, 10);
    expect(bigramF1("北京是首都", "今天下雨")).toBe(0);
  });

  it("rougeL：字符级 LCS F1", () => {
    expect(rougeL("北京是中国的首都", "北京是中国的首都")).toBeCloseTo(1, 10);
    expect(rougeL("北京是首都", "北京是中国的首都")).toBeGreaterThan(0);
  });

  it("pointCoverage：要点被文本覆盖的比例", () => {
    expect(pointCoverage(["北京是首都", "上海是直辖市"], "北京是中国的首都")).toBeCloseTo(0.5, 10);
    expect(pointCoverage([], "任意文本")).toBe(0);
  });

  it("containsAnyKeyword 忽略大小写与空白", () => {
    expect(containsAnyKeyword("答案是 Shanghai", ["shang hai"])).toBe(true);
    expect(containsAnyKeyword("答案是北京", ["上海"])).toBe(false);
  });
});
