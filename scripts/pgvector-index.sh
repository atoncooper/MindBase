#!/usr/bin/env bash
# pgvector-index.sh — HNSW 索引运维（RAG 向量表 cloud_drive_chunks）。
#
# 向量检索默认精确扫描（vector.indexMode=none）。当表增长到全表扫描过慢时，
# 可用 HNSW 索引（vector.indexMode=hnsw）以建索引时间与内存换取更低查询延迟：
#
#   status  查看 pgvector 扩展 / 向量表 / 索引状态与体积（只读）
#   create  并发构建 HNSW 索引（CREATE INDEX CONCURRENTLY，不阻塞写入）
#   drop    并发删除 HNSW 索引（回到精确扫描）
#
# app-ts 在 vector.indexMode=hnsw 时启动即建索引；本脚本用于运维侧预建
# （大表建索引慢，避免每次上线都阻塞启动）或回滚索引，无需改应用配置。
#
# 索引参数与 config/default.yaml 对齐：
#   m = 16（vector.hnswM）、ef_construction = 64（vector.hnswEfConstruction）；
#   ef_search 是查询期会话参数，不是建索引参数。
#
# 用法（仓库根执行，数据面容器已启动）：
#   scripts/pgvector-index.sh status
#   scripts/pgvector-index.sh create
#   scripts/pgvector-index.sh drop
#
# 环境变量覆盖：
#   PG_SVC              postgres compose 服务名（默认 postgres）
#   PGVECTOR_SCHEMA     schema（默认 public）
#   PGVECTOR_TABLE      向量表（默认 cloud_drive_chunks）
#   PGVECTOR_INDEX      HNSW 索引名（默认 idx_cdc_hnsw；非默认表自动加后缀，与 app-ts 命名一致）
#   PGVECTOR_HNSW_M     HNSW m 参数（默认 16）
#   PGVECTOR_HNSW_EF_CONSTRUCTION  HNSW ef_construction（默认 64）
#
# 退出码：0 成功；1 前置条件/执行失败；2 参数错误。
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

PG_SVC=${PG_SVC:-postgres}
PGVECTOR_SCHEMA=${PGVECTOR_SCHEMA:-public}
PGVECTOR_TABLE=${PGVECTOR_TABLE:-cloud_drive_chunks}
PGVECTOR_HNSW_M=${PGVECTOR_HNSW_M:-16}
PGVECTOR_HNSW_EF_CONSTRUCTION=${PGVECTOR_HNSW_EF_CONSTRUCTION:-64}

usage() {
  sed -n '2,40p' "$0"
}

die_usage() {
  echo "ERROR: $*" >&2
  echo "用法：$0 {status|create|drop}" >&2
  exit 2
}

die() {
  echo "ERROR: $*" >&2
  exit 1
}

# 标识符直接拼进 SQL，先做白名单校验（字母/下划线开头，仅字母数字下划线）。
require_ident() {
  local label="$1" value="$2"
  case "$value" in
    ''|[0-9]*|*[!A-Za-z0-9_]*) die_usage "$label 不是合法 SQL 标识符：$value" ;;
  esac
}

require_positive_int() {
  local label="$1" value="$2"
  case "$value" in
    ''|*[!0-9]*) die_usage "$label 必须是正整数：$value" ;;
  esac
  [ "$value" -gt 0 ] || die_usage "$label 必须大于 0：$value"
}

require_ident "PGVECTOR_SCHEMA" "$PGVECTOR_SCHEMA"
require_ident "PGVECTOR_TABLE" "$PGVECTOR_TABLE"
require_positive_int "PGVECTOR_HNSW_M" "$PGVECTOR_HNSW_M"
require_positive_int "PGVECTOR_HNSW_EF_CONSTRUCTION" "$PGVECTOR_HNSW_EF_CONSTRUCTION"

# 与 app-ts 的索引命名保持一致：生产表固定 idx_cdc_hnsw，其他表加表名后缀并截断到 63 字符。
DEFAULT_INDEX="idx_cdc_hnsw"
if [ "$PGVECTOR_TABLE" != "cloud_drive_chunks" ]; then
  SUFFIX="$(printf '%s' "$PGVECTOR_TABLE" | tr -c 'A-Za-z0-9_' '_' | sed 's/_*$//')"
  DEFAULT_INDEX="idx_cdc_hnsw_${SUFFIX}"
  DEFAULT_INDEX="${DEFAULT_INDEX:0:63}"
fi
PGVECTOR_INDEX=${PGVECTOR_INDEX:-$DEFAULT_INDEX}
require_ident "PGVECTOR_INDEX" "$PGVECTOR_INDEX"

REL="${PGVECTOR_SCHEMA}.${PGVECTOR_TABLE}"
INDEX_REL="${PGVECTOR_SCHEMA}.${PGVECTOR_INDEX}"

# psql 在容器内执行：用户/库名取容器自身的 POSTGRES_USER/POSTGRES_DB，不在宿主命令行暴露密码。
pg_q() {
  printf '%s\n' "$1" | docker compose exec -T "$PG_SVC" \
    sh -c 'exec psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tA -v ON_ERROR_STOP=1'
}

# DDL 关闭 statement_timeout（大表建/删索引可能远超默认 15s），并保持自动提交。
pg_ddl() {
  printf '%s\n' "$1" | docker compose exec -T -e PGOPTIONS='-c statement_timeout=0' "$PG_SVC" \
    sh -c 'exec psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1'
}

require_stack() {
  if [ -z "$(docker compose ps -q "$PG_SVC" 2>/dev/null || true)" ]; then
    die "postgres 服务（$PG_SVC）未运行：先启动数据面（docker compose up -d postgres）"
  fi
}

extension_version() {
  pg_q "SELECT extversion FROM pg_extension WHERE extname = 'vector';"
}

table_exists() {
  local result
  result="$(pg_q "SELECT to_regclass('$REL') IS NOT NULL;")"
  [ "$result" = "t" ]
}

index_state() {
  # 输出：<是否有效>（索引不存在时为空）
  pg_q "SELECT i.indisvalid FROM pg_index i WHERE i.indexrelid = to_regclass('$INDEX_REL')::oid;"
}

show_table() {
  if ! table_exists; then
    echo "[pgvector-index] table $REL: 不存在（先启动 app-ts 完成建表/入库）"
    echo "hint: vector.table=cloud_drive_chunks 由 app-ts 启动时建表；空库时检索返回空结果。"
    return
  fi
  local rows size
  rows="$(pg_q "SELECT reltuples::bigint FROM pg_class WHERE oid = to_regclass('$REL')::oid;")"
  size="$(pg_q "SELECT pg_size_pretty(pg_total_relation_size('$REL'::regclass));")"
  echo "[pgvector-index] table $REL: 存在，约 $rows 行，总大小 $size"
}

show_indexes() {
  echo "[pgvector-index] 向量表上的索引："
  local rows
  rows="$(pg_q "SELECT indexname || ' :: ' || indexdef FROM pg_indexes WHERE schemaname = '$PGVECTOR_SCHEMA' AND tablename = '$PGVECTOR_TABLE' ORDER BY indexname;")"
  if [ -z "$rows" ]; then
    echo "  (无)"
  else
    printf '%s\n' "$rows" | sed 's/^/  /'
  fi
}

show_hnsw() {
  local state
  state="$(index_state)"
  if [ -z "$state" ]; then
    echo "[pgvector-index] HNSW 索引 $INDEX_REL: 不存在（精确扫描）"
    return
  fi
  local size
  size="$(pg_q "SELECT pg_size_pretty(pg_relation_size('$INDEX_REL'::regclass));")"
  echo "[pgvector-index] HNSW 索引 $INDEX_REL: 存在，大小 $size，valid=$state"
  if [ "$state" != "t" ]; then
    echo "WARN: 索引处于无效状态（并发构建失败/被中断），先 drop 再 create 重建"
  fi
}

cmd_status() {
  require_stack
  local version
  version="$(extension_version)"
  if [ -z "$version" ]; then
    echo "[pgvector-index] pgvector 扩展: 未安装（app-ts 初始化时会 CREATE EXTENSION vector）"
  else
    echo "[pgvector-index] pgvector 扩展: $version"
  fi
  show_table
  if table_exists; then
    show_hnsw
    show_indexes
  fi
  echo "hint: vector.indexMode=none 时不使用该索引（精确扫描）；启用 HNSW 需 VECTOR__INDEX_MODE=hnsw 并重启 app-ts。"
}

cmd_create() {
  require_stack
  if [ -z "$(extension_version)" ]; then
    die "pgvector 扩展未安装：先启动 app-ts（初始化会 CREATE EXTENSION vector）或手工 CREATE EXTENSION vector"
  fi
  table_exists || die "向量表 $REL 不存在：先启动 app-ts 完成建表/入库"
  local state
  state="$(index_state)"
  if [ "$state" = "t" ]; then
    echo "[pgvector-index] HNSW 索引 $INDEX_REL 已存在且有效，跳过"
    return
  fi
  if [ -n "$state" ]; then
    die "HNSW 索引 $INDEX_REL 存在但无效：先执行 $0 drop，再重新 create"
  fi
  echo "[pgvector-index] 构建 HNSW 索引 $INDEX_REL（m=$PGVECTOR_HNSW_M, ef_construction=$PGVECTOR_HNSW_EF_CONSTRUCTION）..."
  pg_ddl "CREATE INDEX CONCURRENTLY IF NOT EXISTS $PGVECTOR_INDEX ON $REL USING hnsw (embedding vector_cosine_ops) WITH (m = $PGVECTOR_HNSW_M, ef_construction = $PGVECTOR_HNSW_EF_CONSTRUCTION);"
  state="$(index_state)"
  [ "$state" = "t" ] || die "索引创建后校验失败（valid=$state）：检查 PostgreSQL 日志"
  echo "[pgvector-index] 完成：$INDEX_REL 已就绪"
  echo "hint: 设置 VECTOR__INDEX_MODE=hnsw 并重启 app-ts 才会使用该索引。"
}

cmd_drop() {
  require_stack
  local state
  state="$(index_state)"
  if [ -z "$state" ]; then
    echo "[pgvector-index] HNSW 索引 $INDEX_REL 不存在，跳过"
    return
  fi
  echo "[pgvector-index] 删除 HNSW 索引 $INDEX_REL ..."
  pg_ddl "DROP INDEX CONCURRENTLY IF EXISTS $INDEX_REL;"
  if [ -n "$(index_state)" ]; then
    die "索引仍存在：检查是否有其他会话占用或权限不足"
  fi
  echo "[pgvector-index] 完成：已回到精确扫描"
  echo "WARN: 若 vector.indexMode=hnsw，app-ts 下次启动会重新建索引；回滚请同时设置 VECTOR__INDEX_MODE=none。"
}

[ $# -ge 1 ] || die_usage "缺少子命令"
case "$1" in
  status) cmd_status ;;
  create) cmd_create ;;
  drop) cmd_drop ;;
  -h|--help) usage ;;
  *) die_usage "未知子命令：$1" ;;
esac
