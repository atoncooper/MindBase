import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { stringify as stringifyYaml } from "yaml";
import {
  DEFAULT_JUDGE_BASE_URL,
  DEFAULT_RAG_EVAL_CONFIG_FILE,
  DEFAULT_RAG_EVAL_CONFIG_PATH,
  RagEvalConfigError,
  loadRagEvalConfig,
  normalizeRagEvalConfig,
  resolveRagEvalConfigPath,
} from "./src/config.js";

/**
 * 配置加载器单测：定位优先级（显式 path > RAG_EVAL_CONFIG > 包内默认）、
 * 路径解析基准（配置文件目录）、zod 严格校验（未知字段/重复项/非法阈值）、
 * 默认值与错误码。全部离线（临时目录 + 临时 YAML），不读真实数据集。
 */

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "rag-eval-config-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** 最小合法配置（其余字段由 schema 默认值补齐）。 */
function baseConfig(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    dataset: { path: "./dataset/cloud-drive.jsonl", recordingsDir: "./dataset/recordings" },
    retrieval: { k: [5, 10], variants: [{ id: "dense" }] },
    ...overrides,
  };
}

function writeConfig(config: unknown, dir = tempDir()): string {
  const path = join(dir, "rag-eval.config.yaml");
  writeFileSync(path, typeof config === "string" ? config : stringifyYaml(config), "utf8");
  return path;
}

function expectConfigError(fn: () => unknown, code: string): RagEvalConfigError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(RagEvalConfigError);
    expect((err as RagEvalConfigError).code).toBe(code);
    return err as RagEvalConfigError;
  }
  throw new Error("期望抛出 RagEvalConfigError，但调用成功返回了");
}

// ---------------------------------------------------------------------------
// 包内默认配置
// ---------------------------------------------------------------------------

describe("loadRagEvalConfig — 包内默认配置", () => {
  it("加载提交在包内的 rag-eval.config.yaml 并通过严格校验", () => {
    // env: {} —— 不受开发者本机 RAG_EVAL_CONFIG 等环境变量影响，断言稳定
    const cfg = loadRagEvalConfig({ env: {} });

    expect(cfg.sourcePath).toBe(DEFAULT_RAG_EVAL_CONFIG_PATH);
    expect(cfg.sourcePath.endsWith(DEFAULT_RAG_EVAL_CONFIG_FILE)).toBe(true);
    expect(cfg.configDir).toBe(dirname(DEFAULT_RAG_EVAL_CONFIG_PATH));
    expect(cfg.version).toBe(1);

    expect(cfg.dataset.path).toBe(resolve(cfg.configDir, "dataset/crud-rag/golden.jsonl"));
    expect(cfg.dataset.format).toBe("jsonl");
    expect(cfg.dataset.queryField).toBe("query");
    expect(cfg.dataset.corpusDir).toBe(resolve(cfg.configDir, "dataset/crud-rag/corpus"));
    expect(cfg.dataset.recordingsDir).toBe(resolve(cfg.configDir, "dataset/crud-rag/recordings"));

    expect(cfg.retrieval.k).toEqual([5, 10]);
    expect(cfg.retrieval.defaultK).toBe(8);
    expect(cfg.retrieval.variants).toEqual([{ id: "dense", rerank: false, hybrid: false }]);

    expect(cfg.metrics).toEqual(["recall", "hitRate", "mrr", "ndcg", "map"]);
    expect(cfg.thresholds).toEqual({ "recall@5": 0.6, "map@5": 0.35, "ndcg@10": 0.5 });
    expect(cfg.embedding).toEqual({
      model: "bge-m3",
      dimension: 1024,
      baseUrl: "http://127.0.0.1:11434/v1",
      apiKey: "ollama",
      cacheDir: resolve(cfg.configDir, "dataset/crud-rag/.cache/embeddings"),
    });
    expect(cfg.storage).toMatchObject({
      host: "127.0.0.1",
      port: 55432,
      database: "rag_eval",
      user: "rager",
      password: "rag_eval_pw",
      ssl: false,
    });
    expect(cfg.judge).toEqual({
      enabled: false,
      model: "",
      baseUrl: DEFAULT_JUDGE_BASE_URL,
      apiKey: "",
      maxCases: 0,
      minScore: 0,
      rubricPath: null,
    });
    expect(cfg.run).toEqual({ mode: "offline", concurrency: 4, ingestConcurrency: 2, timeoutMs: 120000 });
    expect(cfg.report.formats).toEqual(["json", "markdown"]);
    expect(cfg.report.dir).toBe(resolve(cfg.configDir, "reports"));
  });

  it("默认路径常量指向包内配置且为绝对路径", () => {
    expect(DEFAULT_RAG_EVAL_CONFIG_PATH).toBe(resolve(DEFAULT_RAG_EVAL_CONFIG_PATH));
    expect(DEFAULT_RAG_EVAL_CONFIG_PATH.endsWith(DEFAULT_RAG_EVAL_CONFIG_FILE)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 定位与路径解析
// ---------------------------------------------------------------------------

describe("loadRagEvalConfig — 定位优先级与路径解析", () => {
  it("显式 path 优先于 RAG_EVAL_CONFIG", () => {
    const viaPath = writeConfig(baseConfig({ retrieval: { k: [7], variants: [{ id: "dense" }] } }));
    const viaEnv = writeConfig(baseConfig({ retrieval: { k: [9], variants: [{ id: "dense" }] } }));

    const cfg = loadRagEvalConfig({ path: viaPath, env: { RAG_EVAL_CONFIG: viaEnv } });

    expect(cfg.sourcePath).toBe(viaPath);
    expect(cfg.retrieval.k).toEqual([7]);
  });

  it("RAG_EVAL_CONFIG 覆盖包内默认路径", () => {
    const custom = writeConfig(baseConfig());
    const cfg = loadRagEvalConfig({ env: { RAG_EVAL_CONFIG: custom } });
    expect(cfg.sourcePath).toBe(custom);
  });

  it("相对 dataset/recordings/judge/report 路径按配置文件目录解析", () => {
    const root = tempDir();
    const configDir = join(root, "nested");
    mkdirSync(configDir, { recursive: true });
    const configPath = join(configDir, "rag-eval.config.yaml");
    writeFileSync(
      configPath,
      stringifyYaml({
        version: 1,
        dataset: { path: "../data/cases.jsonl", corpusDir: "./corpus", recordingsDir: "./recordings" },
        retrieval: { k: [3], variants: [{ id: "dense" }] },
        judge: { enabled: true, model: "z-ai/glm-5.3-flash", apiKey: "sk-test", maxCases: 3, rubricPath: "./rubric.md" },
        report: { dir: "../out" },
      }),
      "utf8",
    );

    const cfg = loadRagEvalConfig({ path: configPath });

    expect(cfg.dataset.path).toBe(resolve(root, "data", "cases.jsonl"));
    expect(cfg.dataset.corpusDir).toBe(resolve(configDir, "corpus"));
    expect(cfg.dataset.recordingsDir).toBe(resolve(configDir, "recordings"));
    expect(cfg.judge.rubricPath).toBe(resolve(configDir, "rubric.md"));
    expect(cfg.report.dir).toBe(resolve(root, "out"));
  });

  it("绝对路径原样保留", () => {
    const root = tempDir();
    const absoluteDataset = join(root, "abs", "cases.jsonl");
    const absoluteRecordings = join(root, "abs", "recordings");
    const configPath = writeConfig(
      baseConfig({
        dataset: { path: absoluteDataset, recordingsDir: absoluteRecordings },
        report: { dir: join(root, "abs", "reports") },
      }),
    );

    const cfg = loadRagEvalConfig({ path: configPath });

    expect(cfg.dataset.path).toBe(absoluteDataset);
    expect(cfg.dataset.recordingsDir).toBe(absoluteRecordings);
    expect(cfg.report.dir).toBe(join(root, "abs", "reports"));
  });

  it("相对显式 path 按 cwd 选项解析", () => {
    const root = tempDir();
    writeConfig(baseConfig(), root);
    const cfg = loadRagEvalConfig({ path: "rag-eval.config.yaml", cwd: root });
    expect(cfg.sourcePath).toBe(join(root, "rag-eval.config.yaml"));
  });
});

describe("resolveRagEvalConfigPath", () => {
  it("path > env > 包内默认（不读文件）", () => {
    expect(resolveRagEvalConfigPath({ env: {} })).toBe(DEFAULT_RAG_EVAL_CONFIG_PATH);
    expect(resolveRagEvalConfigPath({ path: "/tmp/a.yaml", env: {} })).toBe(resolve("/tmp/a.yaml"));
    expect(resolveRagEvalConfigPath({ env: { RAG_EVAL_CONFIG: "/tmp/b.yaml" } })).toBe(resolve("/tmp/b.yaml"));
    expect(resolveRagEvalConfigPath({ path: "x.yaml", cwd: "/tmp", env: { RAG_EVAL_CONFIG: "/tmp/b.yaml" } })).toBe(
      resolve("/tmp/x.yaml"),
    );
  });
});

// ---------------------------------------------------------------------------
// 读取/解析/校验错误
// ---------------------------------------------------------------------------

describe("loadRagEvalConfig — 错误码与提示", () => {
  it("配置文件不存在 → config_not_found，报错带路径", () => {
    const missing = join(tempDir(), "nope.yaml");
    const err = expectConfigError(() => loadRagEvalConfig({ path: missing }), "config_not_found");
    expect(err.message).toContain(missing);
    expect(err.configPath).toBe(missing);
  });

  it("非法 YAML → config_parse_failed", () => {
    const path = writeConfig("version: [unclosed");
    const err = expectConfigError(() => loadRagEvalConfig({ path }), "config_parse_failed");
    expect(err.configPath).toBe(path);
  });

  it("空文件 → config_invalid（不是静默默认）", () => {
    const path = writeConfig("");
    expectConfigError(() => loadRagEvalConfig({ path }), "config_invalid");
  });

  it("未知顶层/嵌套字段 → config_invalid（防拼写错误）", () => {
    const root = expectConfigError(
      () => loadRagEvalConfig({ path: writeConfig({ ...baseConfig(), extra: true }) }),
      "config_invalid",
    );
    expect(root.message).toContain("extra");

    const nested = expectConfigError(
      () =>
        loadRagEvalConfig({
          path: writeConfig(baseConfig({ dataset: { path: "x.jsonl", recordingsDir: "rec", unknown: 1 } })),
        }),
      "config_invalid",
    );
    expect(nested.message).toContain("unknown");
  });

  it("校验失败信息包含字段路径，便于定位", () => {
    const err = expectConfigError(
      () => loadRagEvalConfig({ path: writeConfig(baseConfig({ retrieval: { k: [0], variants: [{ id: "d" }] } })) }),
      "config_invalid",
    );
    expect(err.message).toContain("retrieval.k");
  });
});

// ---------------------------------------------------------------------------
// 结构/枚举/一致性约束
// ---------------------------------------------------------------------------

describe("schema — 枚举与一致性约束", () => {
  it("未知指标 → config_invalid", () => {
    expectConfigError(
      () => loadRagEvalConfig({ path: writeConfig(baseConfig({ metrics: ["rouge"] })) }),
      "config_invalid",
    );
  });

  it("版本号不是 1 → config_invalid", () => {
    expectConfigError(
      () => loadRagEvalConfig({ path: writeConfig(baseConfig({ version: 2 })) }),
      "config_invalid",
    );
  });

  it("重复的 k / 变体 id / metrics / 报告格式 → config_invalid", () => {
    const cases: Array<Record<string, unknown>> = [
      baseConfig({ retrieval: { k: [5, 5], variants: [{ id: "dense" }] } }),
      baseConfig({ retrieval: { k: [5], variants: [{ id: "a" }, { id: "a" }] } }),
      baseConfig({ metrics: ["recall", "recall"] }),
      baseConfig({ report: { formats: ["json", "json"] } }),
    ];
    for (const config of cases) {
      expectConfigError(() => loadRagEvalConfig({ path: writeConfig(config) }), "config_invalid");
    }
  });

  it("阈值 key 必须形如 <metric>@<k>", () => {
    const err = expectConfigError(
      () => loadRagEvalConfig({ path: writeConfig(baseConfig({ thresholds: { recall: 0.8 } })) }),
      "config_invalid",
    );
    expect(err.message).toContain("recall@5");
  });

  it("阈值引用的 k 必须在 retrieval.k 中", () => {
    const err = expectConfigError(
      () => loadRagEvalConfig({ path: writeConfig(baseConfig({ thresholds: { "recall@3": 0.8 } })) }),
      "config_invalid",
    );
    expect(err.message).toContain("k=3");
  });

  it("阈值引用的指标必须在 metrics 中", () => {
    expectConfigError(
      () =>
        loadRagEvalConfig({
          path: writeConfig(baseConfig({ metrics: ["recall"], thresholds: { "mrr@5": 0.8 } })),
        }),
      "config_invalid",
    );
  });

  it("阈值必须在 [0,1]", () => {
    expectConfigError(
      () => loadRagEvalConfig({ path: writeConfig(baseConfig({ thresholds: { "recall@5": 1.5 } })) }),
      "config_invalid",
    );
  });

  it("judge.enabled=true 但未配置模型 → config_invalid", () => {
    const err = expectConfigError(
      () => loadRagEvalConfig({ path: writeConfig(baseConfig({ judge: { enabled: true } })) }),
      "config_invalid",
    );
    expect(err.message).toContain("judge.model");
  });

  it("judge.minScore 必须在 [0,5]，且只在 judge.enabled=true 时允许非 0", () => {
    expectConfigError(
      () =>
        loadRagEvalConfig({
          path: writeConfig(baseConfig({ judge: { enabled: true, model: "m", minScore: 6 } })),
        }),
      "config_invalid",
    );

    const disabled = expectConfigError(
      () => loadRagEvalConfig({ path: writeConfig(baseConfig({ judge: { minScore: 3 } })) }),
      "config_invalid",
    );
    expect(disabled.message).toContain("judge.minScore");
  });

  it("judge 开启且配置完整时正常加载（含 minScore）", () => {
    const cfg = loadRagEvalConfig({
      path: writeConfig(
        baseConfig({
          judge: {
            enabled: true,
            model: "z-ai/glm-5.3-flash",
            apiKey: "sk-test",
            maxCases: 5,
            minScore: 4,
            rubricPath: "./rubric.md",
          },
        }),
      ),
      env: {},
    });
    expect(cfg.judge.enabled).toBe(true);
    expect(cfg.judge.model).toBe("z-ai/glm-5.3-flash");
    expect(cfg.judge.apiKey).toBe("sk-test");
    expect(cfg.judge.maxCases).toBe(5);
    expect(cfg.judge.minScore).toBe(4);
    expect(cfg.judge.rubricPath).toBe(resolve(dirname(cfg.sourcePath), "rubric.md"));
  });

  it("judge.enabled=true 但缺少 apiKey → config_invalid", () => {
    const err = expectConfigError(
      () => loadRagEvalConfig({ path: writeConfig(baseConfig({ judge: { enabled: true, model: "m" } })), env: {} }),
      "config_invalid",
    );
    expect(err.message).toContain("judge.apiKey");
  });

  it("judge.baseUrl 必须是 http(s) URL", () => {
    expectConfigError(
      () => loadRagEvalConfig({ path: writeConfig(baseConfig({ judge: { baseUrl: "api.openai.com/v1" } })), env: {} }),
      "config_invalid",
    );
  });

  it("未开启判分时允许预填 model/apiKey（不强制、不校验）", () => {
    const cfg = loadRagEvalConfig({
      path: writeConfig(baseConfig({ judge: { model: "gpt-4o-mini", apiKey: "sk-pre" } })),
      env: {},
    });
    expect(cfg.judge.enabled).toBe(false);
    expect(cfg.judge.model).toBe("gpt-4o-mini");
    expect(cfg.judge.apiKey).toBe("sk-pre");
  });

  it("offline 模式缺少 recordingsDir → config_invalid；live 模式允许缺省", () => {
    expectConfigError(
      () => loadRagEvalConfig({ path: writeConfig(baseConfig({ dataset: { path: "x.jsonl" } })) }),
      "config_invalid",
    );

    const cfg = loadRagEvalConfig({
      path: writeConfig(baseConfig({ dataset: { path: "x.jsonl" }, run: { mode: "live" } })),
    });
    expect(cfg.run.mode).toBe("live");
    expect(cfg.dataset.recordingsDir).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// judge：apiKey + model 在配置文件中显式指定
// ---------------------------------------------------------------------------

describe("judge — apiKey / model / baseUrl 由配置提供", () => {
  it("enabled=true 时显式配置 model + apiKey（baseUrl 默认 OpenAI 兼容端点）", () => {
    const cfg = loadRagEvalConfig({
      path: writeConfig(baseConfig({ judge: { enabled: true, model: "gpt-4o-mini", apiKey: "sk-literal" } })),
      env: {},
    });
    expect(cfg.judge.enabled).toBe(true);
    expect(cfg.judge.model).toBe("gpt-4o-mini");
    expect(cfg.judge.apiKey).toBe("sk-literal");
    expect(cfg.judge.baseUrl).toBe(DEFAULT_JUDGE_BASE_URL);
  });

  it("支持自定义 baseUrl（任意 OpenAI 兼容端点）", () => {
    const cfg = loadRagEvalConfig({
      path: writeConfig(
        baseConfig({
          judge: {
            enabled: true,
            model: "qwen-plus",
            apiKey: "sk-x",
            baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
          },
        }),
      ),
      env: {},
    });
    expect(cfg.judge.baseUrl).toBe("https://dashscope.aliyuncs.com/compatible-mode/v1");
  });

  it("apiKey 为字面量直写（不做环境变量替换）", () => {
    const cfg = loadRagEvalConfig({
      path: writeConfig(baseConfig({ judge: { enabled: true, model: "gpt-4o-mini", apiKey: "sk-literal-123" } })),
      env: {},
    });
    expect(cfg.judge.apiKey).toBe("sk-literal-123");

    // 形如 ${VAR} 的字符串也按字面量保留，不会去读环境变量
    const literal = loadRagEvalConfig({
      path: writeConfig(
        baseConfig({ judge: { enabled: true, model: "gpt-4o-mini", apiKey: "${RAG_EVAL_JUDGE_API_KEY}" } }),
      ),
      env: { RAG_EVAL_JUDGE_API_KEY: "sk-from-env" },
    });
    expect(literal.judge.apiKey).toBe("${RAG_EVAL_JUDGE_API_KEY}");
  });
});

// ---------------------------------------------------------------------------
// embedding：模型/维度/独立网关
// ---------------------------------------------------------------------------

describe("embedding — 模型、维度与网关覆盖", () => {
  it("缺省 = 复用生产口径（model 空、dimension 0、网关为空）", () => {
    const cfg = loadRagEvalConfig({ path: writeConfig(baseConfig()), env: {} });
    expect(cfg.embedding).toEqual({
      model: "",
      dimension: 0,
      baseUrl: null,
      apiKey: null,
      cacheDir: resolve(dirname(cfg.sourcePath), "dataset/.cache/embeddings"),
    });
  });

  it("可显式指定模型与期望维度（用于对比候选 embedding 模型）", () => {
    const cfg = loadRagEvalConfig({
      path: writeConfig(baseConfig({ embedding: { model: "bge-m3", dimension: 1024 } })),
      env: {},
    });
    expect(cfg.embedding.model).toBe("bge-m3");
    expect(cfg.embedding.dimension).toBe(1024);
    expect(cfg.embedding.baseUrl).toBeNull();
    expect(cfg.embedding.apiKey).toBeNull();
  });

  it("可覆盖独立 OpenAI 兼容网关（baseUrl + apiKey 成对 + 显式模型）", () => {
    const cfg = loadRagEvalConfig({
      path: writeConfig(
        baseConfig({
          embedding: {
            model: "bge-m3",
            baseUrl: "http://127.0.0.1:9997/v1",
            apiKey: "sk-local",
          },
        }),
      ),
      env: {},
    });
    expect(cfg.embedding.baseUrl).toBe("http://127.0.0.1:9997/v1");
    expect(cfg.embedding.apiKey).toBe("sk-local");
  });

  it("cacheDir 默认 dataset/.cache/embeddings；留空 = 关闭缓存；相对路径按配置目录解析", () => {
    const custom = loadRagEvalConfig({
      path: writeConfig(baseConfig({ embedding: { cacheDir: "../cache/emb" } })),
      env: {},
    });
    expect(custom.embedding.cacheDir).toBe(resolve(dirname(custom.sourcePath), "../cache/emb"));
    expect(custom.embedding.cacheDir).not.toBeNull();

    const disabled = loadRagEvalConfig({
      path: writeConfig(baseConfig({ embedding: { cacheDir: "" } })),
      env: {},
    });
    expect(disabled.embedding.cacheDir).toBeNull();
  });

  it("baseUrl 与 apiKey 必须成对配置", () => {
    const onlyBase = expectConfigError(
      () =>
        loadRagEvalConfig({
          path: writeConfig(baseConfig({ embedding: { model: "m", baseUrl: "http://x/v1" } })),
          env: {},
        }),
      "config_invalid",
    );
    expect(onlyBase.message).toContain("embedding.baseUrl");

    expectConfigError(
      () =>
        loadRagEvalConfig({
          path: writeConfig(baseConfig({ embedding: { model: "m", apiKey: "sk-x" } })),
          env: {},
        }),
      "config_invalid",
    );
  });

  it("自定义网关必须显式指定模型", () => {
    const err = expectConfigError(
      () =>
        loadRagEvalConfig({
          path: writeConfig(
            baseConfig({ embedding: { baseUrl: "http://127.0.0.1:9997/v1", apiKey: "sk-local" } }),
          ),
          env: {},
        }),
      "config_invalid",
    );
    expect(err.message).toContain("embedding.model");
  });

  it("embedding.baseUrl 必须 http(s)，dimension 不能为负", () => {
    expectConfigError(
      () =>
        loadRagEvalConfig({
          path: writeConfig(
            baseConfig({ embedding: { model: "m", baseUrl: "127.0.0.1:9997", apiKey: "sk" } }),
          ),
          env: {},
        }),
      "config_invalid",
    );
    expectConfigError(
      () =>
        loadRagEvalConfig({
          path: writeConfig(baseConfig({ embedding: { dimension: -1 } })),
          env: {},
        }),
      "config_invalid",
    );
  });
});

// ---------------------------------------------------------------------------
// 默认值
// ---------------------------------------------------------------------------

describe("schema — 默认值与归一化", () => {
  it("最小配置补齐默认值，k 升序排列", () => {
    const cfg = normalizeRagEvalConfig(
      { version: 1, dataset: { path: "cases.jsonl", recordingsDir: "rec" }, retrieval: { k: [10, 5] } },
      { configPath: join(tempDir(), "cfg.yaml") },
    );

    expect(cfg.dataset.format).toBe("jsonl");
    expect(cfg.dataset.queryField).toBe("query");
    expect(cfg.retrieval.k).toEqual([5, 10]);
    expect(cfg.retrieval.defaultK).toBe(8);
    expect(cfg.retrieval.variants).toEqual([{ id: "default", rerank: false, hybrid: false }]);
    expect(cfg.metrics).toEqual(["recall", "hitRate", "mrr", "ndcg"]);
    expect(cfg.thresholds).toEqual({});
    expect(cfg.embedding).toEqual({
      model: "",
      dimension: 0,
      baseUrl: null,
      apiKey: null,
      cacheDir: resolve(cfg.configDir, "dataset/.cache/embeddings"),
    });
    expect(cfg.judge).toEqual({
      enabled: false,
      model: "",
      baseUrl: DEFAULT_JUDGE_BASE_URL,
      apiKey: "",
      maxCases: 0,
      minScore: 0,
      rubricPath: null,
    });
    expect(cfg.run).toEqual({ mode: "offline", concurrency: 4, ingestConcurrency: 2, timeoutMs: 30000 });
    expect(cfg.report).toEqual({ formats: ["json"], dir: resolve(dirname(cfg.sourcePath), "reports") });
  });

  it("normalizeRagEvalConfig 是纯函数：不要求文件真实存在", () => {
    const configPath = join(tempDir(), "not-created", "cfg.yaml");
    const cfg = normalizeRagEvalConfig(
      { version: 1, dataset: { path: "./a.jsonl", recordingsDir: "./rec" }, retrieval: { k: [5] } },
      { configPath },
    );
    expect(cfg.sourcePath).toBe(configPath);
    expect(cfg.configDir).toBe(dirname(configPath));
    expect(cfg.dataset.path).toBe(resolve(dirname(configPath), "a.jsonl"));
  });

  it("normalizeRagEvalConfig 校验失败抛 config_invalid（不返回半成品）", () => {
    expectConfigError(
      () => normalizeRagEvalConfig({ version: 1 }, { configPath: join(tempDir(), "cfg.yaml") }),
      "config_invalid",
    );
  });
});
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// storage（独立 pgvector 评估库）
// ---------------------------------------------------------------------------

describe("storage 段", () => {
  it("缺省为 null（复用生产 config.postgres）", () => {
    const cfg = normalizeRagEvalConfig(baseConfig(), {
      configPath: join(tempDir(), "rag-eval.config.yaml"),
    });
    expect(cfg.storage).toBeNull();
  });

  it("解析独立评估库（连接参数全部直写在配置里）并按配置目录绝对化 tlsRootCert", () => {
    const root = tempDir();
    const cfg = normalizeRagEvalConfig(
      baseConfig({
        storage: {
          host: "127.0.0.1",
          port: 55432,
          database: "rag_eval",
          user: "rager",
          password: "rag_eval_pw",
          ssl: false,
          tlsRootCert: "./certs/dev-ca.crt",
          poolMax: 4,
        },
      }),
      { configPath: join(root, "rag-eval.config.yaml") },
    );
    expect(cfg.storage).toMatchObject({
      host: "127.0.0.1",
      port: 55432,
      database: "rag_eval",
      user: "rager",
      password: "rag_eval_pw",
      ssl: false,
      poolMax: 4,
    });
    expect(cfg.storage?.tlsRootCert).toBe(resolve(root, "certs/dev-ca.crt"));
  });

  it("storage 未配置字段走 schema 默认值", () => {
    const cfg = normalizeRagEvalConfig(
      baseConfig({ storage: { host: "127.0.0.1" } }),
      { configPath: join(tempDir(), "rag-eval.config.yaml") },
    );
    expect(cfg.storage).toMatchObject({
      host: "127.0.0.1",
      port: 55432,
      database: "rag_eval",
      user: "rager",
      password: "",
      ssl: false,
      tlsRootCert: "",
      tlsServerName: "",
      poolMax: 4,
      connectionTimeoutMs: 5000,
      statementTimeoutMs: 15000,
    });
  });

  it("storage 未知字段 → config_invalid（严格校验）", () => {
    expectConfigError(
      () =>
        normalizeRagEvalConfig(baseConfig({ storage: { host: "127.0.0.1", unknown: 1 } }), {
          configPath: join(tempDir(), "rag-eval.config.yaml"),
        }),
      "config_invalid",
    );
  });
});

describe("thresholds — map 指标", () => {
  it("map@k 可作为门禁阈值", () => {
    const cfg = loadRagEvalConfig({
      path: writeConfig(
        baseConfig({ metrics: ["recall", "map"], thresholds: { "map@5": 0.5 } }),
      ),
      env: {},
    });
    expect(cfg.thresholds).toEqual({ "map@5": 0.5 });
  });
});
describe("generation 配置", () => {
  it("默认关闭且参数有安全默认值", () => {
    const cfg = normalizeRagEvalConfig(baseConfig(), { configPath: join(tempDir(), "cfg.yaml") });
    expect(cfg.generation).toMatchObject({
      enabled: false,
      model: "",
      baseUrl: null,
      apiKey: null,
      maxContextChars: 6000,
      maxTokens: 512,
      temperature: 0,
      timeoutMs: 60000,
    });
  });

  it("enabled=true 但未配 model → config_invalid", () => {
    expectConfigError(
      () =>
        normalizeRagEvalConfig(baseConfig({ generation: { enabled: true } }), {
          configPath: join(tempDir(), "cfg.yaml"),
        }),
      "config_invalid",
    );
  });

  it("baseUrl 与 apiKey 必须成对", () => {
    expectConfigError(
      () =>
        normalizeRagEvalConfig(
          baseConfig({ generation: { baseUrl: "http://127.0.0.1:11434/v1" } }),
          { configPath: join(tempDir(), "cfg.yaml") },
        ),
      "config_invalid",
    );
  });
});

