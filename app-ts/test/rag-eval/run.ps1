<#
.SYNOPSIS
  跑 RAG 评估：入库/检索录制 -> 离线指标报告。
  评估库（PostgreSQL/pgvector）由使用者自行启动，本脚本不会启动/停止任何容器。

.EXAMPLE
  ./run.ps1                 # 按 rag-eval.config.yaml 录制 + 离线评估
  ./run.ps1 -SkipRecord     # 只做离线评估（已有 recordings）
#>
param(
  [switch]$SkipRecord
)

$ErrorActionPreference = "Stop"
$ragEvalDir = $PSScriptRoot
$appTsDir = Split-Path (Split-Path $ragEvalDir -Parent) -Parent
$config = "test/rag-eval/rag-eval.config.yaml"

Push-Location $appTsDir
try {
  if (-not $SkipRecord) {
    Write-Host "[rag-eval] 入库 + 检索录制（需评估库已启动）" -ForegroundColor Cyan
    npm run eval:rag -- --config $config --mode record
    if ($LASTEXITCODE -ne 0) { throw "录制失败（exit=$LASTEXITCODE）；请确认评估库已由你手动启动" }
  }
  Write-Host "[rag-eval] 离线评估" -ForegroundColor Cyan
  npm run eval:rag -- --config $config
  exit $LASTEXITCODE
} finally {
  Pop-Location
}
