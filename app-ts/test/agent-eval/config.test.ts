import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { stringify as stringifyYaml } from "yaml";
import {
  AgentEvalConfigError,
  DEFAULT_AGENT_EVAL_CONFIG_FILE,
  DEFAULT_AGENT_EVAL_CONFIG_PATH,
  DEFAULT_JUDGE_BASE_URL,
  loadAgentEvalConfig,
  normalizeAgentEvalConfig,
  resolveAgentEvalConfigPath,
} from "./src/config.js";

/**
 * 配置加载器单测：定位优先级、路径解析、zod 严格校验、默认值与错误码。
 * 全部离线（临时目录 + 临时 YAML），不读真实 golden 任务集。
 */

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "agent-eval-config-"));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** 最小合法配置（其余字段由 schema 默认值补齐；默认 replay 需 replayDir）。 */
function baseConfig(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    dataset: { path: "./dataset/tasks.jsonl", replayDir: "./dataset/replay" },
    ...overrides,
  };
}

function writeConfig(config: unknown, dir = tempDir()): string {
  const path = join(dir, "agent-eval.config.yaml");
  writeFileSync(path, typeof config === "string" ? config : stringifyYaml(config), "utf8");
  return path;
}

function expectConfigError(fn: () => unknown, code: string): AgentEvalConfigError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(AgentEvalConfigError);
    expect((err as AgentEvalConfigError).code).toBe(code);
    return err as AgentEvalConfigError;
  }
  throw new Error("期望抛出 AgentEvalConfigError，但调用成功返回了");
}

// ---------------------------------------------------------------------------
// 默认配置
// ---------------------------------------------------------------------------

describe("loadAgentEvalConfig — 包内默认配置", () => {
  it("加载提交在包内的 agent-eval.config.yaml 并通过严格校验", () => {
    const cfg = loadAgentEvalConfig({ env: {} });

    expect(cfg.sourcePath).toBe(DEFAULT_AGENT_EVAL_CONFIG_PATH);
    expect(cfg.sourcePath.endsWith(DEFAULT_AGENT_EVAL_CONFIG_FILE)).toBe(true);
    expect(cfg.configDir).toBe(dirname(DEFAULT_AGENT_EVAL_CONFIG_PATH));
    expect(cfg.version).toBe(1);

    expect(cfg.dataset.path).toBe(resolve(cfg.configDir, "dataset/tasks.jsonl"));
    expect(cfg.dataset.format).toBe("jsonl");
    expect(cfg.dataset.taskField).toBe("task");
    expect(cfg.dataset.replayDir).toBe(resolve(cfg.configDir, "dataset/replay"));

    expect(cfg.agent).toEqual({
      name: "main",
      model: "deepseek-v4.1-flash",
      codingPlanModel: "",
      allowTools: [],
      denyTools: [],
      maxSteps: 20,
      timeoutMs: 300000,
    });

    expect(cfg.metrics).toEqual(["taskSuccess", "toolSelection", "steps", "tokens", "judge"]);
    expect(cfg.thresholds).toEqual({ taskSuccess: 0.7, toolSelection: 0.8, toolCompletion: 0.9 });
    expect(cfg.judge).toMatchObject({
      enabled: true,
      model: "qwen3.5:4b",
      baseUrl: "http://127.0.0.1:11434/v1",
      apiKey: "ollama",
      minScore: 0,
      maxCases: 0,
      rubricPath: null,
    });
    expect(cfg.run).toEqual({
      mode: "replay",
      concurrency: 2,
      cacheDir: resolve(cfg.configDir, "dataset/.cache"),
    });
    expect(cfg.live).toEqual({
      baseUrl: "http://127.0.0.1:18000",
      path: "/chat/ask/stream",
      uid: "990001",
      sessionIdPrefix: "agent-eval",
      timeoutMs: 600000,
      tls: { caFile: null, insecure: false },
      headers: {},
    });
    expect(cfg.report.formats).toEqual(["json", "markdown"]);
    expect(cfg.report.dir).toBe(resolve(cfg.configDir, "reports"));
  });

  it("默认路径常量指向包内配置且为绝对路径", () => {
    expect(DEFAULT_AGENT_EVAL_CONFIG_PATH).toBe(resolve(DEFAULT_AGENT_EVAL_CONFIG_PATH));
    expect(DEFAULT_AGENT_EVAL_CONFIG_PATH.endsWith(DEFAULT_AGENT_EVAL_CONFIG_FILE)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 定位优先级与路径解析
// ---------------------------------------------------------------------------

describe("loadAgentEvalConfig — 定位优先级与路径解析", () => {
  it("显式 path 优先于 AGENT_EVAL_CONFIG", () => {
    const viaPath = writeConfig(baseConfig({ agent: { name: "main", maxSteps: 7 } }));
    const viaEnv = writeConfig(baseConfig({ agent: { name: "main", maxSteps: 9 } }));

    const cfg = loadAgentEvalConfig({ path: viaPath, env: { AGENT_EVAL_CONFIG: viaEnv } });

    expect(cfg.sourcePath).toBe(viaPath);
    expect(cfg.agent.maxSteps).toBe(7);
  });

  it("AGENT_EVAL_CONFIG 覆盖包内默认路径", () => {
    const custom = writeConfig(baseConfig());
    const cfg = loadAgentEvalConfig({ env: { AGENT_EVAL_CONFIG: custom } });
    expect(cfg.sourcePath).toBe(custom);
  });

  it("相对 dataset/replay/judge/cache/report 路径按配置文件目录解析", () => {
    const root = tempDir();
    const configDir = join(root, "nested");
    mkdirSync(configDir, { recursive: true });
    const configPath = join(configDir, "agent-eval.config.yaml");
    writeFileSync(
      configPath,
      stringifyYaml({
        version: 1,
        dataset: { path: "../data/tasks.jsonl", replayDir: "./replay" },
        judge: { enabled: true, model: "gpt-4o-mini", apiKey: "sk-test", rubricPath: "./rubric.md" },
        run: { cacheDir: "../cache" },
        live: { tls: { caFile: "./certs/ca.pem" } },
        report: { dir: "../out" },
      }),
      "utf8",
    );

    const cfg = loadAgentEvalConfig({ path: configPath });

    expect(cfg.dataset.path).toBe(resolve(root, "data", "tasks.jsonl"));
    expect(cfg.dataset.replayDir).toBe(resolve(configDir, "replay"));
    expect(cfg.judge.rubricPath).toBe(resolve(configDir, "rubric.md"));
    expect(cfg.run.cacheDir).toBe(resolve(root, "cache"));
    expect(cfg.live.tls.caFile).toBe(resolve(configDir, "certs", "ca.pem"));
    expect(cfg.report.dir).toBe(resolve(root, "out"));
  });

  it("绝对路径原样保留", () => {
    const root = tempDir();
    const absDataset = join(root, "abs", "tasks.jsonl");
    const absReplay = join(root, "abs", "replay");
    const configPath = writeConfig(
      baseConfig({
        dataset: { path: absDataset, replayDir: absReplay },
        report: { dir: join(root, "abs", "reports") },
      }),
    );
    const cfg = loadAgentEvalConfig({ path: configPath });
    expect(cfg.dataset.path).toBe(absDataset);
    expect(cfg.dataset.replayDir).toBe(absReplay);
    expect(cfg.report.dir).toBe(join(root, "abs", "reports"));
  });

  it("相对显式 path 按 cwd 选项解析", () => {
    const root = tempDir();
    writeConfig(baseConfig(), root);
    const cfg = loadAgentEvalConfig({ path: "agent-eval.config.yaml", cwd: root });
    expect(cfg.sourcePath).toBe(join(root, "agent-eval.config.yaml"));
  });
});

describe("resolveAgentEvalConfigPath", () => {
  it("path > env > 包内默认（不读文件）", () => {
    expect(resolveAgentEvalConfigPath({ env: {} })).toBe(DEFAULT_AGENT_EVAL_CONFIG_PATH);
    expect(resolveAgentEvalConfigPath({ path: "/tmp/a.yaml", env: {} })).toBe(resolve("/tmp/a.yaml"));
    expect(resolveAgentEvalConfigPath({ env: { AGENT_EVAL_CONFIG: "/tmp/b.yaml" } })).toBe(resolve("/tmp/b.yaml"));
    expect(
      resolveAgentEvalConfigPath({ path: "x.yaml", cwd: "/tmp", env: { AGENT_EVAL_CONFIG: "/tmp/b.yaml" } }),
    ).toBe(resolve("/tmp/x.yaml"));
  });
});

// ---------------------------------------------------------------------------
// 错误码
// ---------------------------------------------------------------------------

describe("loadAgentEvalConfig — 错误码与提示", () => {
  it("配置文件不存在 → config_not_found，报错带路径", () => {
    const missing = join(tempDir(), "nope.yaml");
    const err = expectConfigError(() => loadAgentEvalConfig({ path: missing }), "config_not_found");
    expect(err.message).toContain(missing);
    expect(err.configPath).toBe(missing);
  });

  it("非法 YAML → config_parse_failed", () => {
    const path = writeConfig("version: [unclosed");
    const err = expectConfigError(() => loadAgentEvalConfig({ path }), "config_parse_failed");
    expect(err.configPath).toBe(path);
  });

  it("空文件 → config_invalid", () => {
    expectConfigError(() => loadAgentEvalConfig({ path: writeConfig("") }), "config_invalid");
  });

  it("未知顶层/嵌套字段 → config_invalid（防拼写错误）", () => {
    const root = expectConfigError(
      () => loadAgentEvalConfig({ path: writeConfig({ ...baseConfig(), extra: true }) }),
      "config_invalid",
    );
    expect(root.message).toContain("extra");

    const nested = expectConfigError(
      () =>
        loadAgentEvalConfig({
          path: writeConfig(baseConfig({ agent: { unknown: 1 } })),
        }),
      "config_invalid",
    );
    expect(nested.message).toContain("unknown");
  });

  it("校验失败信息包含字段路径", () => {
    const err = expectConfigError(
      () => loadAgentEvalConfig({ path: writeConfig(baseConfig({ agent: { maxSteps: 0 } })) }),
      "config_invalid",
    );
    expect(err.message).toContain("agent.maxSteps");
  });
});

// ---------------------------------------------------------------------------
// 结构/枚举/一致性约束
// ---------------------------------------------------------------------------

describe("schema — 枚举与一致性约束", () => {
  it("未知指标 → config_invalid；版本不是 1 → config_invalid", () => {
    expectConfigError(
      () => loadAgentEvalConfig({ path: writeConfig(baseConfig({ metrics: ["rouge"] })) }),
      "config_invalid",
    );
    expectConfigError(
      () => loadAgentEvalConfig({ path: writeConfig(baseConfig({ version: 2 })) }),
      "config_invalid",
    );
  });

  it("重复的 metrics/报告格式/工具 → config_invalid", () => {
    const cases: Array<Record<string, unknown>> = [
      baseConfig({ metrics: ["taskSuccess", "taskSuccess"] }),
      baseConfig({ report: { formats: ["json", "json"] } }),
      baseConfig({ agent: { allowTools: ["run_code", "run_code"] } }),
      baseConfig({ agent: { denyTools: ["web_search", "web_search"] } }),
    ];
    for (const config of cases) {
      expectConfigError(() => loadAgentEvalConfig({ path: writeConfig(config) }), "config_invalid");
    }
  });

  it("allowTools 与 denyTools 不能重叠", () => {
    const err = expectConfigError(
      () =>
        loadAgentEvalConfig({
          path: writeConfig(baseConfig({ agent: { allowTools: ["run_code"], denyTools: ["run_code"] } })),
        }),
      "config_invalid",
    );
    expect(err.message).toContain("run_code");
  });

  it("非法 agent 名 / maxSteps / timeoutMs → config_invalid", () => {
    for (const agent of [{ name: "unknown" }, { maxSteps: 0 }, { timeoutMs: -1 }]) {
      expectConfigError(
        () => loadAgentEvalConfig({ path: writeConfig(baseConfig({ agent })) }),
        "config_invalid",
      );
    }
  });

  it("live 段：baseUrl 必须 http(s)、path 以 / 开头、uid 是正整数", () => {
    for (const live of [
      { baseUrl: "127.0.0.1:8000" },
      { path: "chat/ask/stream" },
      { uid: "abc" },
      { uid: "0" },
      { timeoutMs: 0 },
    ]) {
      expectConfigError(
        () => loadAgentEvalConfig({ path: writeConfig(baseConfig({ live })) }),
        "config_invalid",
      );
    }
  });

  it("live.tls：caFile 按配置目录解析、insecure 透传、空 caFile = 系统 CA", () => {
    const root = tempDir();
    const configDir = join(root, "nested");
    mkdirSync(configDir, { recursive: true });
    const configPath = join(configDir, "agent-eval.config.yaml");
    writeFileSync(
      configPath,
      stringifyYaml(
        baseConfig({
          live: { baseUrl: "https://127.0.0.1:8443", tls: { caFile: "../certs/ca.pem", insecure: true } },
        }),
      ),
      "utf8",
    );
    const cfg = loadAgentEvalConfig({ path: configPath });
    expect(cfg.live.tls).toEqual({ caFile: resolve(root, "certs", "ca.pem"), insecure: true });

    const abs = join(root, "abs-ca.pem");
    const absCfg = loadAgentEvalConfig({
      path: writeConfig(baseConfig({ live: { tls: { caFile: abs } } })),
      env: {},
    });
    expect(absCfg.live.tls.caFile).toBe(abs);

    const defaultCfg = loadAgentEvalConfig({
      path: writeConfig(baseConfig({ live: { tls: { caFile: "  " } } })),
      env: {},
    });
    expect(defaultCfg.live.tls).toEqual({ caFile: null, insecure: false });
  });

  it("live.tls 类型错误/未知字段 → config_invalid", () => {
    for (const tls of [{ insecure: "yes" }, { caFile: 123 }, { cert: "x" }]) {
      expectConfigError(
        () => loadAgentEvalConfig({ path: writeConfig(baseConfig({ live: { tls } })) }),
        "config_invalid",
      );
    }
  });

  it("agent.model 与 codingPlanModel 互斥", () => {
    expectConfigError(
      () =>
        loadAgentEvalConfig({
          path: writeConfig(
            baseConfig({ agent: { model: "z-ai/glm-5.3-flash", codingPlanModel: "glm-5.3" } }),
          ),
          env: {},
        }),
      "config_invalid",
    );
  });

  it("阈值 key 只支持 taskSuccess/toolSelection，值在 [0,1]", () => {
    expectConfigError(
      () => loadAgentEvalConfig({ path: writeConfig(baseConfig({ thresholds: { recall: 0.8 } })) }),
      "config_invalid",
    );
    expectConfigError(
      () => loadAgentEvalConfig({ path: writeConfig(baseConfig({ thresholds: { taskSuccess: 1.5 } })) }),
      "config_invalid",
    );
    expectConfigError(
      () => loadAgentEvalConfig({ path: writeConfig(baseConfig({ thresholds: { steps: 1 } })) }),
      "config_invalid",
    );
    const ok = loadAgentEvalConfig({
      path: writeConfig(baseConfig({ thresholds: { taskSuccess: 0.8, toolSelection: 0.9 } })),
      env: {},
    });
    expect(ok.thresholds).toEqual({ taskSuccess: 0.8, toolSelection: 0.9 });
  });

  it("judge 开启必须给 model + apiKey；baseUrl 可留空；URL 校验；关闭时 minScore 必须为 0", () => {
    expectConfigError(
      () => loadAgentEvalConfig({ path: writeConfig(baseConfig({ judge: { enabled: true } })) }),
      "config_invalid",
    );
    expectConfigError(
      () => loadAgentEvalConfig({ path: writeConfig(baseConfig({ judge: { enabled: true, model: "m" } })) }),
      "config_invalid",
    );
    expectConfigError(
      () =>
        loadAgentEvalConfig({
          path: writeConfig(baseConfig({ judge: { enabled: true, model: "m", baseUrl: "http://x/v1" } })),
        }),
      "config_invalid",
    );
    expectConfigError(
      () =>
        loadAgentEvalConfig({
          path: writeConfig(
            baseConfig({ judge: { enabled: true, model: "m", baseUrl: "127.0.0.1:9999", apiKey: "sk" } }),
          ),
        }),
      "config_invalid",
    );
    expectConfigError(
      () => loadAgentEvalConfig({ path: writeConfig(baseConfig({ judge: { minScore: 3 } })) }),
      "config_invalid",
    );
    expectConfigError(
      () =>
        loadAgentEvalConfig({
          path: writeConfig(
            baseConfig({ judge: { enabled: true, model: "m", apiKey: "sk", minScore: 6 } }),
          ),
        }),
      "config_invalid",
    );
  });

  it("replay 模式缺 replayDir → config_invalid；live 允许缺省", () => {
    expectConfigError(
      () =>
        loadAgentEvalConfig({ path: writeConfig(baseConfig({ dataset: { path: "tasks.jsonl" } })) }),
      "config_invalid",
    );
    const live = loadAgentEvalConfig({
      path: writeConfig(baseConfig({ dataset: { path: "tasks.jsonl" }, run: { mode: "live" } })),
      env: {},
    });
    expect(live.run.mode).toBe("live");
    expect(live.dataset.replayDir).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 默认值与纯函数
// ---------------------------------------------------------------------------

describe("schema — 默认值与归一化", () => {
  it("最小配置补齐默认值", () => {
    const cfg = normalizeAgentEvalConfig(
      { version: 1, dataset: { path: "tasks.jsonl", replayDir: "replay" } },
      { configPath: join(tempDir(), "cfg.yaml") },
    );

    expect(cfg.dataset.format).toBe("jsonl");
    expect(cfg.dataset.taskField).toBe("task");
    expect(cfg.agent).toEqual({
      name: "main",
      model: "",
      codingPlanModel: "",
      allowTools: [],
      denyTools: [],
      maxSteps: 20,
      timeoutMs: 300000,
    });
    expect(cfg.metrics).toEqual(["taskSuccess", "toolSelection", "steps", "tokens", "judge"]);
    expect(cfg.thresholds).toEqual({});
    expect(cfg.judge).toEqual({
      enabled: false,
      model: "",
      baseUrl: DEFAULT_JUDGE_BASE_URL,
      apiKey: "",
      minScore: 0,
      maxCases: 0,
      rubricPath: null,
    });
    expect(cfg.run).toEqual({ mode: "replay", concurrency: 2, cacheDir: resolve(dirname(cfg.sourcePath), "dataset/.cache") });
    expect(cfg.live).toEqual({
      baseUrl: "http://127.0.0.1:8000",
      path: "/chat/ask/stream",
      uid: "990001",
      sessionIdPrefix: "agent-eval",
      timeoutMs: 600000,
      tls: { caFile: null, insecure: false },
      headers: {},
    });
    expect(cfg.report).toEqual({ formats: ["json", "markdown"], dir: resolve(dirname(cfg.sourcePath), "reports") });
  });

  it("cacheDir 留空 = 关闭缓存", () => {
    const cfg = normalizeAgentEvalConfig(
      { version: 1, dataset: { path: "tasks.jsonl", replayDir: "replay" }, run: { cacheDir: "" } },
      { configPath: join(tempDir(), "cfg.yaml") },
    );
    expect(cfg.run.cacheDir).toBeNull();
  });

  it("normalizeAgentEvalConfig 是纯函数：不要求文件真实存在", () => {
    const configPath = join(tempDir(), "not-created", "cfg.yaml");
    const cfg = normalizeAgentEvalConfig(
      { version: 1, dataset: { path: "./a.jsonl", replayDir: "./r" } },
      { configPath },
    );
    expect(cfg.sourcePath).toBe(configPath);
    expect(cfg.configDir).toBe(dirname(configPath));
    expect(cfg.dataset.path).toBe(resolve(dirname(configPath), "a.jsonl"));
  });

  it("normalizeAgentEvalConfig 校验失败抛 config_invalid（不返回半成品）", () => {
    expectConfigError(
      () => normalizeAgentEvalConfig({ version: 1 }, { configPath: join(tempDir(), "cfg.yaml") }),
      "config_invalid",
    );
  });
});
