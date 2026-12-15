#!/usr/bin/env bash
# 跑 RAG 评估：入库/检索录制 -> 离线指标报告。
# 评估库（PostgreSQL/pgvector）由使用者自行启动，本脚本不会启动/停止任何容器。
#   ./run.sh [--skip-record]
set -euo pipefail

RAG_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_TS_DIR="$(cd "$RAG_DIR/../.." && pwd)"
CONFIG="test/rag-eval/rag-eval.config.yaml"
SKIP_RECORD=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --skip-record) SKIP_RECORD=1; shift ;;
    *) echo "未知参数：$1" >&2; exit 2 ;;
  esac
done

cd "$APP_TS_DIR"
if [[ "$SKIP_RECORD" -eq 0 ]]; then
  echo "[rag-eval] 入库 + 检索录制（需评估库已启动）"
  npm run eval:rag -- --config "$CONFIG" --mode record
fi
echo "[rag-eval] 离线评估"
npm run eval:rag -- --config "$CONFIG"
