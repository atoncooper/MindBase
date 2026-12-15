#!/usr/bin/env tsx
import { runAgentEvalCli } from "../test/agent-eval/src/cli.js";

/** Agent 质量评估 CLI 入口：参数解析/过滤/执行/退出码见 test/agent-eval/src/cli.ts。 */
process.exitCode = await runAgentEvalCli(process.argv.slice(2));
