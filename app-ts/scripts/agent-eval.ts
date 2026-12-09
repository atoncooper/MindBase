#!/usr/bin/env tsx
import { dirname, resolve } from "node:path";
import {
  AgentEvalConfigError,
  loadAgentEvalConfig,
  type AgentEvalRunMode,
} from "../test/agent-eval/config.js";
import { AgentEvalDatasetError } from "../test/agent-eval/dataset.js";
import { runAgentEval } from "../test/agent-eval/runner.js";
import {
  buildAgentEvalReport,
  loadBaselineMetrics,
  renderAgentEvalMarkdown,
  writeAgentEvalReport,
} from "../test/agent-eval/report.js";

/**
 * Agent 质量评估 CLI。
 *
 *   npm run eval:agent                         # replay：读 dataset/replay 录制，CI/本地确定性
 *   npm run eval:agent -- --mode live          # live：调已运行的 app-ts，并写回录制
 *   npm run eval:agent -- --config <path>      # 指定配置
 *   npm run eval:agent -- --baseline <json>    # 与基线报告对比
 *   npm run eval:agent -- --report-only        # 只出报告，不因失败返回非 0（供观察）
 *
 * 退出码：0 通过；1 门禁/任务失败；2 配置/数据集/运行异常。
 */

interface CliArgs {
  config?: string;
  mode?: AgentEvalRunMode;
  baseline?: string;
  reportOnly: boolean;
  help: boolean;
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = { reportOnly: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string;
    if (arg === "--help" || arg === "-h") {
      args.help = true;
    } else if (arg === "--report-only") {
      args.reportOnly = true;
    } else if (arg.startsWith("--config=")) {
      args.config = arg.slice("--config=".length);
    } else if (arg === "--config") {
      args.config = argv[++i];
    } else if (arg.startsWith("--mode=")) {
      const value = arg.slice("--mode=".length);
      if (value !== "replay" && value !== "live") throw new Error("--mode 只支持 replay|live");
      args.mode = value;
    } else if (arg === "--mode") {
      const value = argv[++i];
      if (value !== "replay" && value !== "live") throw new Error("--mode 只支持 replay|live");
      args.mode = value;
    } else if (arg.startsWith("--baseline=")) {
      args.baseline = arg.slice("--baseline=".length);
    } else if (arg === "--baseline") {
      args.baseline = argv[++i];
    } else {
      throw new Error("未知参数：" + arg);
    }
  }
  return args;
}

function printHelp(): void {
  process.stdout.write(
    [
      "用法: npm run eval:agent -- [选项]",
      "",
      "  --config <path>    指定 agent-eval.config.yaml（缺省 AGENT_EVAL_CONFIG / 包内默认）",
      "  --mode replay|live  覆盖 run.mode（replay=读录制；live=调已运行 app-ts 并录制）",
      "  --baseline <path>  与基线报告 JSON 对比（写入 Markdown）",
      "  --report-only      只出报告，不因任务/门禁失败返回非 0",
      "  --help             显示帮助",
      "",
    ].join("\n"),
  );
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return 0;
  }

  const config = loadAgentEvalConfig({ path: args.config });
  process.stdout.write(
    "[agent-eval] mode=" + (args.mode ?? config.run.mode) + " dataset=" + config.dataset.path +
      " agent=" + config.agent.name + " judge=" + (config.judge.enabled ? "on" : "off") + "\n",
  );

  const outcome = await runAgentEval({
    config,
    mode: args.mode,
    onProgress: (result, index, total) => {
      process.stdout.write(
        "  [" + index + "/" + total + "] " + result.taskId + " (" + result.agent + ") " +
          (result.passed ? "PASS" : "FAIL") +
          (result.judge ? " judge=" + result.judge.score.toFixed(1) : "") +
          (result.durationMs ? " " + result.durationMs + "ms" : "") + "\n",
      );
    },
  });

  const baselinePath = args.baseline ? resolve(args.baseline) : null;
  const baselineMetrics = baselinePath ? loadBaselineMetrics(baselinePath) : null;
  const report = buildAgentEvalReport({
    config,
    mode: outcome.mode,
    results: outcome.results,
    metrics: outcome.metrics,
    gates: outcome.gates,
    baselinePath,
    baselineMetrics,
  });
  const files = writeAgentEvalReport(config, report);

  const m = outcome.metrics;
  process.stdout.write(
    "\n[agent-eval] tasks=" + m.totalTasks + " passed=" + m.passedTasks +
      " success=" + (m.taskSuccessRate * 100).toFixed(1) + "%" +
      " toolSelection=" + (m.toolSelectionRate * 100).toFixed(1) + "%" +
      " avgSteps=" + m.avgSteps.toFixed(1) +
      " avgTokens=" + m.avgTokens.toFixed(0) +
      (m.judgeAverage === null ? "" : " judge=" + m.judgeAverage.toFixed(2)) + "\n",
  );
  if (outcome.gates.length > 0) {
    for (const gate of outcome.gates) {
      process.stdout.write(
        "  gate " + gate.metric + ": " + gate.actual.toFixed(3) + " >= " + gate.threshold + " -> " + (gate.ok ? "PASS" : "FAIL") + "\n",
      );
    }
  }
  process.stdout.write("[agent-eval] report: " + (files.markdownPath ?? files.jsonPath ?? "(未写)") + "\n");

  if (args.reportOnly) return 0;
  return outcome.allPassed ? 0 : 1;
}

main()
  .then((code) => process.exit(code))
  .catch((err: unknown) => {
    const known = err instanceof AgentEvalConfigError || err instanceof AgentEvalDatasetError;
    process.stderr.write("[agent-eval] " + (known ? "" : "运行失败：") + (err instanceof Error ? err.message : String(err)) + "\n");
    process.exit(known ? 2 : 2);
  });
