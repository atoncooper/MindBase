import { describe, expect, it } from "vitest";
import {
  buildGrepSnippet,
  escapeLikePattern,
  findGrepMatches,
  locateGrepMatch,
  validateGrepRegex,
} from "../../src/rag/grep.js";

describe("grep helpers", () => {
  it("locates literal matches case-insensitively and computes the 1-based line", () => {
    const body = "第一行内容\n第二行包含 Error-42 错误码\n第三行";
    expect(locateGrepMatch(body, "error-42", false)).toEqual({ index: body.indexOf("Error-42"), length: 8 });
    const result = buildGrepSnippet(body, "error-42", false, 240);
    expect(result.line).toBe(2);
    expect(result.snippet).toBe("第二行包含 Error-42 错误码");
  });

  it("supports regex mode and rejects invalid regex syntax", () => {
    const body = "alpha 123 beta 456";
    expect(locateGrepMatch(body, "\\d+", true)?.index).toBe(6);
    expect(validateGrepRegex("(unclosed")).not.toBeNull();
    expect(validateGrepRegex("abc.*")).toBeNull();
    expect(buildGrepSnippet(body, "none", false, 240).line).toBeUndefined();
  });

  it("trims long matching lines around the match", () => {
    const body = "x".repeat(300) + "NEEDLE" + "y".repeat(300);
    const result = buildGrepSnippet(body, "needle", false, 80);
    expect(result.snippet.length).toBeLessThanOrEqual(82);
    expect(result.snippet).toContain("NEEDLE");
    expect(result.snippet.startsWith("…")).toBe(true);
    expect(result.snippet.endsWith("…")).toBe(true);
  });

  it("collects multiple document match lines and escapes LIKE wildcards", () => {
    const body = "第一行 needle\n第二行无\n第三行 NEEDLE again\n第四行 needle";
    expect(findGrepMatches(body, "needle", false, 2, 240)).toEqual([
      { line: 1, snippet: "第一行 needle" },
      { line: 3, snippet: "第三行 NEEDLE again" },
    ]);
    expect(findGrepMatches("a.b axb", "a.b", false, 5, 240)).toEqual([{ line: 1, snippet: "a.b axb" }]);
    expect(findGrepMatches("x", "(unclosed", true, 5, 240)).toEqual([]);
    expect(escapeLikePattern("50%_foo\\bar")).toBe("50\\%\\_foo\\\\bar");
  });
});
