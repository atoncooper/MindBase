#!/usr/bin/env tsx
import { runRagEvalCli } from "../test/rag-eval/src/cli.js";

/**
 * RAG 质量评估 CLI 的进程入口：参数解析、模式分发与退出码在
 * test/rag-eval/src/cli.ts（可单测）；本文件只把进程参数交给它并退出。
 *
 *   npm run eval:rag                          # 离线回放（默认）
 *   npm run eval:rag -- --mode record         # 入库 + 检索录制（需要 PostgreSQL/pgvector + embedding 网关）
 *   node --import tsx scripts/rag-eval.ts --help
 *
 * 退出码：0 通过/成功；1 门禁未通过或录制存在失败 case；2 参数/配置/数据集/回放/前置错误。
 */
runRagEvalCli(process.argv.slice(2))
  .then((code) => process.exit(code))
  .catch((err: unknown) => {
    process.stderr.write("[rag-eval] 运行失败：" + (err instanceof Error ? err.message : String(err)) + "\n");
    process.exit(2);
  });
