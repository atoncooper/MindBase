import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { EmbeddingsClient } from "../../../src/llm/embeddings.js";

/**
 * 评测用 embedding 磁盘缓存：按 (model, embeddingText) 内容寻址。
 *
 * 为什么需要：评测反复「灌库 / 换检索变体 / 重跑指标」时，embedding 是按 token
 * 付费的；同一模型对同一输入的向量是确定的，可以安全复用。缓存后：
 *   - 首次入库真实调用网关；
 *   - 之后重复 ingest / 变体检索（query embedding 相同）全部命中，**零 API 成本**。
 *
 * 隔离：缓存文件按模型名 hash 分文件（embeddings-<sha256(model)[:16]>.jsonl），
 * 换模型不会串用旧向量。缓存目录默认 dataset/.cache/embeddings（gitignore）。
 */

export interface CachingEmbeddingsOptions {
  /** 缓存目录（绝对路径，必须非空） */
  dir: string;
  /** 模型名（参与文件名与缓存 key，防止跨模型复用） */
  model: string;
  /** 底层真实 embedding 客户端（网关/本地服务） */
  inner: EmbeddingsClient;
}

export interface EmbeddingCacheStats {
  /** 命中缓存的文本数 */
  hits: number;
  /** 未命中、需要真实调用网关的文本数 */
  misses: number;
  /** 实际送网关的文本数（= misses） */
  embeddedTexts: number;
  /** 本次运行新增写入的缓存条数 */
  writtenEntries: number;
}

interface CacheRow {
  /** 缓存 key = sha256(model + "\n" + text) */
  k: string;
  /** 向量（number[]） */
  v: number[];
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** 包一层 EmbeddingsClient：先查磁盘缓存，未命中再走 inner 并回写。 */
export class CachingEmbeddings implements EmbeddingsClient {
  private readonly dir: string;
  private readonly model: string;
  private readonly inner: EmbeddingsClient;
  private readonly file: string;
  private readonly store = new Map<string, number[]>();
  private readonly stats: EmbeddingCacheStats = { hits: 0, misses: 0, embeddedTexts: 0, writtenEntries: 0 };
  private readonly pendingLines: string[] = [];
  private loaded = false;

  constructor(options: CachingEmbeddingsOptions) {
    this.dir = options.dir.trim();
    if (this.dir.length === 0) {
      throw new Error("CachingEmbeddings 需要非空缓存目录");
    }
    this.model = options.model.trim();
    if (this.model.length === 0) {
      throw new Error("CachingEmbeddings 需要非空模型名（用于缓存隔离）");
    }
    this.inner = options.inner;
    mkdirSync(this.dir, { recursive: true });
    this.file = join(this.dir, "embeddings-" + sha256(this.model).slice(0, 16) + ".jsonl");
  }

  /** 缓存文件绝对路径（便于报告/排查）。 */
  get cacheFile(): string {
    return this.file;
  }

  /** 运行期统计快照。 */
  get cacheStats(): EmbeddingCacheStats {
    return { ...this.stats };
  }

  private key(text: string): string {
    return sha256(this.model + "\n" + text);
  }

  private ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    if (!existsSync(this.file)) return;
    let raw: string;
    try {
      raw = readFileSync(this.file, "utf8");
    } catch {
      return; // 缓存损坏不致命：当作空缓存，继续真实调用
    }
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;
      try {
        const row = JSON.parse(trimmed) as CacheRow;
        if (typeof row?.k !== "string" || !Array.isArray(row.v)) continue;
        const vector = row.v.filter((n): n is number => typeof n === "number" && Number.isFinite(n));
        if (vector.length !== row.v.length) continue;
        this.store.set(row.k, vector);
      } catch {
        // 单行损坏忽略（不因缓存问题阻断评测）
      }
    }
  }

  private flush(): void {
    if (this.pendingLines.length === 0) return;
    try {
      appendFileSync(this.file, this.pendingLines.join("\n") + "\n", "utf8");
    } catch {
      // 缓存只是优化：写盘失败不影响本次评测（下次重新调用网关即可）
    } finally {
      this.pendingLines.length = 0;
    }
  }

  async embedDocuments(texts: string[]): Promise<number[][]> {
    this.ensureLoaded();
    const out: Array<number[] | undefined> = new Array(texts.length);
    const missTexts: string[] = [];
    const missIndexes: number[] = [];

    texts.forEach((text, index) => {
      const hit = this.store.get(this.key(text));
      if (hit !== undefined) {
        out[index] = hit;
        this.stats.hits += 1;
      } else {
        missIndexes.push(index);
        missTexts.push(text);
        this.stats.misses += 1;
      }
    });

    if (missTexts.length > 0) {
      const vectors = await this.inner.embedDocuments(missTexts);
      if (vectors.length !== missTexts.length) {
        throw new Error(
          "embedding 数量不一致：misses=" + missTexts.length + " vectors=" + vectors.length,
        );
      }
      missTexts.forEach((text, offset) => {
        const index = missIndexes[offset] as number;
        const vector = vectors[offset] as number[];
        out[index] = vector;
        this.store.set(this.key(text), vector);
        this.pendingLines.push(JSON.stringify({ k: this.key(text), v: vector } satisfies CacheRow));
      });
      this.stats.embeddedTexts += missTexts.length;
      this.stats.writtenEntries += missTexts.length;
      this.flush();
    }

    return out as number[][];
  }

  async embedQuery(text: string): Promise<number[]> {
    const [vector] = await this.embedDocuments([text]);
    return vector as number[];
  }

  async probeDimension(): Promise<number> {
    // 维度探测不缓存：必须真实打到网关，才能发现模型/网关不可用
    return this.inner.probeDimension();
  }
}
