import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  RagEvalCliError,
  parseRagEvalCliArguments,
  runRagEvalCli,
  type RagEvalCliOverrides,
  type RagEvalRecordOutput,
  type RagEvalRecordRequest,
} from "./src/cli.js";

/**
 * CLI 单测：用临时目录造配置/金标集/回放，覆盖 offline 门禁与过滤、--list、
 * baseline 对比、退出码与 record 模式（注入录制器，不连 PostgreSQL/网关）。
 */

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "rag-eval-cli-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Workspace {
  dir: string;
  configPath: string;
  datasetPath: string;
  recordingsDir: string;
  reportDir: string;
}

interface WorkspaceOptions {
  thresholds?: Record<string, number>;
  mode?: "offline" | "live";
  variants?: Array<{ id: string; rerank?: boolean; hybrid?: boolean }>;
  /** record 模式不写回放目录时传 null（配置里留空）。 */
  recordingsDir?: string | null;
  /** 变体 -> caseId -> 回放命中的 uploadUuid 列表；缺省两变体均全命中。 */
  recordings?: Record<string, Record<string, string[]>>;
  /** 不写回放文件的变体（模拟缺回放）。 */
  omitRecordingsFor?: string[];
}

const DEFAULT_RECORDINGS: Record<string, Record<string, string[]>> = {
  dense: { "q-1": ["eval-a"], "q-2": ["eval-b"] },
  "dense-rerank": { "q-1": ["eval-a"], "q-2": ["eval-b"] },
};

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n", "utf8");
}

/** 造一个可直接跑 offline 的临时工作区（配置/金标集/回放/报告目录）。 */
function createWorkspace(options: WorkspaceOptions = {}): Workspace {
  const dir = tempDir();
  const datasetDir = join(dir, "dataset");
  const datasetPath = join(datasetDir, "cases.jsonl");
  const recordingsDir = join(datasetDir, "recordings");
  const reportDir = join(dir, "reports");

  mkdirSync(datasetDir, { recursive: true });
  const cases = [
    { id: "q-1", query: "云盘 RAG 的分块策略", expected: [{ uploadUuid: "eval-a" }] },
    { id: "q-2", query: "embedding 维度与向量空间", expected: [{ uploadUuid: "eval-b" }] },
    { id: "q-3", query: "如何回答生成类问题", expected: [] },
  ];
  writeFileSync(datasetPath, cases.map((item) => JSON.stringify(item)).join("\n") + "\n", "utf8");

  const omit = new Set(options.omitRecordingsFor ?? []);
  const recordings = options.recordings ?? DEFAULT_RECORDINGS;
  for (const [variant, byCase] of Object.entries(recordings)) {
    if (omit.has(variant)) continue;
    mkdirSync(recordingsDir, { recursive: true });
    const lines = Object.entries(byCase).map(([caseId, uploadUuids]) =>
      JSON.stringify({
        caseId,
        query: caseId,
        documents: uploadUuids.map((uploadUuid, index) => ({
          chunkId: caseId + ":1:" + index,
          uploadUuid,
          score: 1 - index * 0.1,
        })),
      }),
    );
    writeFileSync(join(recordingsDir, variant + ".jsonl"), lines.join("\n") + "\n", "utf8");
  }

  const recordingsConfigured = options.recordingsDir === null ? "" : "./dataset/recordings";
  const config = {
    version: 1,
    dataset: { path: "./dataset/cases.jsonl", recordingsDir: recordingsConfigured },
    retrieval: {
      k: [2],
      defaultK: 2,
      variants: options.variants ?? [{ id: "dense" }, { id: "dense-rerank", rerank: true }],
    },
    metrics: ["recall", "hitRate", "mrr", "ndcg"],
    thresholds: options.thresholds ?? { "recall@2": 0.5 },
    run: { mode: options.mode ?? "offline" },
    report: { formats: ["json", "markdown"], dir: "./reports" },
  };
  const configPath = join(dir, "rag-eval.config.json");
  writeJson(configPath, config);
  return { dir, configPath, datasetPath, recordingsDir, reportDir };
}

async function runCli(
  args: string[],
  overrides: RagEvalCliOverrides = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runRagEvalCli(args, {
    stdout: (line) => stdout.push(line),
    stderr: (line) => stderr.push(line),
    ...overrides,
  });
  return { code, stdout: stdout.join("\n"), stderr: stderr.join("\n") };
}

function readReport(workspace: Workspace): Record<string, unknown> {
  return JSON.parse(readFileSync(join(workspace.reportDir, "rag-eval-report.json"), "utf8")) as Record<string, unknown>;
}

function makeRecordOutput(overrides: Partial<RagEvalRecordOutput> = {}): RagEvalRecordOutput {
  return {
    ingest: { collection: "cloud_drive_chunks_eval", totalChunks: 42, skipped: false, manifestPath: "/tmp/manifest.json" },
    variants: [{ variant: "dense", cases: 2, failed: 0, path: "/tmp/dense.jsonl" }],
    ...overrides,
  };
}

describe("parseRagEvalCliArguments", () => {
  it("默认 offline，支持 --flag=value 与逗号分隔 id", () => {
    expect(parseRagEvalCliArguments([])).toMatchObject({ mode: "offline", variants: [], only: [], force: false });
    expect(
      parseRagEvalCliArguments([
        "--mode=record",
        "--variant=dense,dense-rerank",
        "--only", "q-1,q-2",
        "--force",
      ]),
    ).toMatchObject({ mode: "record", variants: ["dense", "dense-rerank"], only: ["q-1", "q-2"], force: true });
    expect(parseRagEvalCliArguments(["--baseline", "b.json"])).toMatchObject({ mode: "offline", baseline: "b.json" });
  });

  it("非法参数/无意义组合抛 RagEvalCliError", () => {
    const cases: Array<string[]> = [
      ["--mode", "live"],
      ["--unknown"],
      ["--force"],
      ["--baseline", "b.json", "--mode", "record"],
      ["--report-only", "--mode", "record"],
      ["--variant", "dense,dense"],
      ["--config"],
      ["--variant="],
    ];
    for (const argv of cases) {
      expect(() => parseRagEvalCliArguments(argv)).toThrowError(RagEvalCliError);
    }
  });
});

describe("runRagEvalCli offline", () => {
  it("--help 输出用法与退出码并返回 0", async () => {
    const result = await runCli(["--help"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("--mode offline|record");
    expect(result.stdout).toContain("--baseline <json>");
    expect(result.stdout).toContain("node --import tsx scripts/rag-eval.ts");
    expect(result.stdout).toContain("退出码");
  });

  it("默认模式读回放算指标、写报告并返回 0", async () => {
    const workspace = createWorkspace();
    const result = await runCli(["--config", workspace.configPath]);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("[rag-eval] mode=offline");
    expect(result.stdout).toContain("[rag-eval] variant=dense cases=2 recorded=2 missing=0 errors=0");
    expect(result.stdout).toContain("gates=PASS");
    expect(result.stdout).toContain("[rag-eval] report:");

    const report = readReport(workspace);
    expect(report.allPassed).toBe(true);
    expect(report.variants).toHaveLength(2);
    expect(report.results).toHaveLength(4);
    expect(existsSync(join(workspace.reportDir, "rag-eval-report.md"))).toBe(true);
  });

  it("门禁未通过返回 1；--report-only 时返回 0", async () => {
    const workspace = createWorkspace({
      thresholds: { "recall@2": 1 },
      recordings: {
        dense: { "q-1": ["eval-a"], "q-2": [] },
        "dense-rerank": { "q-1": ["eval-a"], "q-2": [] },
      },
    });
    const failed = await runCli(["--config", workspace.configPath]);
    expect(failed.code).toBe(1);
    expect(failed.stdout).toContain("gates=FAIL");
    expect(failed.stdout).toContain("FAIL");

    const reportOnly = await runCli(["--config", workspace.configPath, "--report-only"]);
    expect(reportOnly.code).toBe(0);
  });

  it("--variant 与 --only 过滤评估范围", async () => {
    const workspace = createWorkspace();
    const result = await runCli([
      "--config", workspace.configPath,
      "--variant", "dense",
      "--only", "q-1",
    ]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("cases=1（--only 1 条）");
    expect(result.stdout).toContain("variants=dense");

    const report = readReport(workspace);
    expect((report.variants as Array<{ variant: string }>).map((item) => item.variant)).toEqual(["dense"]);
    expect((report.results as Array<{ caseId: string }>).map((item) => item.caseId)).toEqual(["q-1"]);
  });

  it("未知变体/未知 case 返回 2 并列出可用项", async () => {
    const workspace = createWorkspace();
    const variant = await runCli(["--config", workspace.configPath, "--variant", "nope"]);
    expect(variant.code).toBe(2);
    expect(variant.stderr).toContain("不存在检索变体：nope");
    expect(variant.stderr).toContain("dense");

    const only = await runCli(["--config", workspace.configPath, "--only", "nope"]);
    expect(only.code).toBe(2);
    expect(only.stderr).toContain("不存在 case：nope");
  });

  it("缺回放返回 2 并提示先跑 eval:rag --mode record", async () => {
    const workspace = createWorkspace({ omitRecordingsFor: ["dense-rerank"] });
    const result = await runCli(["--config", workspace.configPath]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("eval:rag --mode record");
  });

  it("--list 打印 case/变体/回放存在性并返回 0", async () => {
    const workspace = createWorkspace({ omitRecordingsFor: ["dense-rerank"] });
    const result = await runCli(["--config", workspace.configPath, "--list"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("q-1: 云盘 RAG 的分块策略");
    expect(result.stdout).toContain("q-3: 如何回答生成类问题");
    expect(result.stdout).toContain("cases=3（检索 2 / 仅生成判分 1）");
    expect(result.stdout).toContain("dense rerank=false hybrid=false recordings=存在");
    expect(result.stdout).toContain("dense-rerank rerank=true hybrid=false recordings=缺失");
  });

  it("--list 在未配置回放目录时显示未配置", async () => {
    const workspace = createWorkspace({ mode: "live", recordingsDir: null });
    const result = await runCli(["--config", workspace.configPath, "--list"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("recordings=未配置");
  });

  it("--baseline 计算逐变体指标 delta 并写入报告", async () => {
    const workspace = createWorkspace();
    const baselinePath = join(workspace.dir, "baseline.json");
    writeJson(baselinePath, {
      schemaVersion: 1,
      generatedAt: "2026-12-01T00:00:00.000Z",
      variants: [{ variant: "dense", metrics: { "recall@2": 0.5 } }],
    });
    const result = await runCli(["--config", workspace.configPath, "--baseline", baselinePath]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("[rag-eval] baseline=" + baselinePath);

    const report = readReport(workspace);
    const baseline = report.baseline as { variants: Array<{ variant: string; metrics: Array<{ key: string; baseline: number; current: number; delta: number }> }> };
    const dense = baseline.variants.find((item) => item.variant === "dense");
    expect(dense?.metrics[0]).toEqual({ key: "recall@2", baseline: 0.5, current: 1, delta: 0.5 });
    expect(readFileSync(join(workspace.reportDir, "rag-eval-report.md"), "utf8")).toContain("## 与基线对比");
  });

  it("--baseline 文件非法返回 2", async () => {
    const workspace = createWorkspace();
    const baselinePath = join(workspace.dir, "baseline.json");
    writeJson(baselinePath, { schemaVersion: 2, variants: [] });
    const result = await runCli(["--config", workspace.configPath, "--baseline", baselinePath]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("schemaVersion");
  });
});

describe("runRagEvalCli record", () => {
  it("配置切到 live、透传 force/过滤条件并汇总录制结果", async () => {
    const workspace = createWorkspace();
    const requests: RagEvalRecordRequest[] = [];
    let recordCalled = false;
    const result = await runCli(
      ["--config", workspace.configPath, "--mode", "record", "--force", "--variant", "dense", "--only", "q-1"],
      {
        record: async (request) => {
          recordCalled = true;
          requests.push(request);
          return makeRecordOutput();
        },
      },
    );
    expect(result.code).toBe(0);
    expect(recordCalled).toBe(true);
    expect(requests[0]?.config.run.mode).toBe("live");
    expect(requests[0]?.force).toBe(true);
    expect(requests[0]?.variants).toEqual(["dense"]);
    expect(requests[0]?.cases?.map((item) => item.id)).toEqual(["q-1"]);
    expect(result.stdout).toContain("[rag-eval] ingest collection=cloud_drive_chunks_eval chunks=42");
    expect(result.stdout).toContain("[rag-eval] record variant=dense cases=2 failed=0 path=/tmp/dense.jsonl");
    expect(result.stdout).toContain("record 完成：variants=1 cases=2 failed=0");
  });

  it("存在失败 case 返回 1 并在 stderr 提示", async () => {
    const workspace = createWorkspace();
    const result = await runCli(["--config", workspace.configPath, "--mode", "record"], {
      record: async () =>
        makeRecordOutput({ variants: [{ variant: "dense", cases: 2, failed: 1, path: "/tmp/dense.jsonl" }] }),
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("1 个 case");
    expect(result.stderr).toContain("录制失败");
  });

  it("hybrid 变体在入库/录制前直接拒绝（返回 2）", async () => {
    const workspace = createWorkspace({ variants: [{ id: "dense" }, { id: "hybrid", hybrid: true }] });
    let recordCalled = false;
    const result = await runCli(["--config", workspace.configPath, "--mode", "record"], {
      record: async () => {
        recordCalled = true;
        return makeRecordOutput();
      },
    });
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("hybrid 变体暂不支持检索录制");
    expect(recordCalled).toBe(false);
  });

  it("前置错误（PostgreSQL/网关）返回 2 并给出可操作提示", async () => {
    const workspace = createWorkspace();
    const result = await runCli(["--config", workspace.configPath, "--mode", "record"], {
      record: async () => {
        const err = new Error("connect ECONNREFUSED 127.0.0.1:5432") as Error & { code: string };
        err.code = "postgres_unavailable";
        throw err;
      },
    });
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("connect ECONNREFUSED");
    expect(result.stderr).toContain("PostgreSQL 17 + pgvector");
    expect(result.stderr).toContain("embedding 网关");
  });

  it("未配置回放目录时 record 返回 2", async () => {
    const workspace = createWorkspace({ mode: "live", recordingsDir: null });
    const result = await runCli(["--config", workspace.configPath, "--mode", "record"], {
      record: async () => makeRecordOutput(),
    });
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("dataset.recordingsDir");
  });
});

