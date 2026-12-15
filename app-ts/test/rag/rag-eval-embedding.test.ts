import { describe, expect, it } from "vitest";
import { config } from "../../src/config/index.js";
import {
  RagEvalRuntimeError,
  assertEmbeddingDimension,
  resolveEvalEmbeddingModel,
} from "../rag-eval/src/rag-runtime.js";

/**
 * 评测 embedding 口径的纯函数契约（不连 PostgreSQL / 网关）：
 *  - 模型：显式覆盖 > app-ts 生产配置；
 *  - 维度：期望 0 = 不校验；>0 时必须与探测值一致（防串库）。
 */

describe("resolveEvalEmbeddingModel", () => {
  it("未配置/空串 = 复用 app-ts 生产 embedding 模型", () => {
    expect(resolveEvalEmbeddingModel()).toBe(config.embedding.model);
    expect(resolveEvalEmbeddingModel("")).toBe(config.embedding.model);
    expect(resolveEvalEmbeddingModel("   ")).toBe(config.embedding.model);
  });

  it("显式模型优先（用于对比候选 embedding 模型）", () => {
    expect(resolveEvalEmbeddingModel("bge-m3")).toBe("bge-m3");
    expect(resolveEvalEmbeddingModel(" text-embedding-v3 ")).toBe("text-embedding-v3");
  });
});

describe("assertEmbeddingDimension", () => {
  it("期望维度为 0 = 不校验（按探测值建库）", () => {
    expect(() => assertEmbeddingDimension(0, 1024)).not.toThrow();
  });

  it("期望维度与探测一致时通过", () => {
    expect(() => assertEmbeddingDimension(1024, 1024)).not.toThrow();
  });

  it("不一致时抛 dimension_mismatch，并带两侧维度", () => {
    try {
      assertEmbeddingDimension(1024, 768);
      throw new Error("expected assertEmbeddingDimension to throw");
    } catch (err) {
      expect(err).toBeInstanceOf(RagEvalRuntimeError);
      const runtimeErr = err as RagEvalRuntimeError;
      expect(runtimeErr.code).toBe("dimension_mismatch");
      expect(runtimeErr.message).toContain("1024");
      expect(runtimeErr.message).toContain("768");
    }
  });
});
