#!/usr/bin/env bash
# 云盘向量索引全量重建（Milvus → PostgreSQL/pgvector 切换后的一次性运维脚本）
#
# 为什么需要它：向量是派生数据。换向量库不搬旧向量，而是让 app-cloud 的
# cloud_vector_tasks 状态机把每个文档「重放」一遍：重新解析（命中 Mongo 缓存）→
# 切块 → embedding → 写入新向量库。本脚本只做「清状态 + 重新入队」，
# 真正的入库由 app-cloud 的 vectorize worker pool 完成（自然限速、可续跑）。
#
# 前置（顺序很重要）：
#   1. 新向量库已就绪：app-ts /health 的 vector.available=true，且已指向 postgres；
#   2. app-cloud 正常，vectorize worker > 0（默认 4，弹性到 16）；
#   3. 在仓库根执行（依赖 docker compose 访问 mysql / postgres 容器）。
#
# 用法：
#   scripts/reindex-cloud-vectors.sh --stats                 # 只看进度/对账
#   scripts/reindex-cloud-vectors.sh --dry-run               # 只统计待重建数量
#   scripts/reindex-cloud-vectors.sh --apply                 # 执行（默认每批 200）
#   scripts/reindex-cloud-vectors.sh --apply --include-failed --batch 500
#
# 成本提醒：重放会重新调用 embedding 网关（按 token 计费）。先 --dry-run。
# 可随时中断再重跑：已清状态+已入队的文档不会被重复处理。
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

MYSQL_SVC=${MYSQL_SVC:-mysql}
MYSQL_DB=${MYSQL_DB:-mind_base}
PG_SVC=${PG_SVC:-postgres}

MODE=dry-run
BATCH=200
INCLUDE_FAILED=0
PRIORITY=pending_low

while [ $# -gt 0 ]; do
  case "$1" in
    --apply) MODE=apply ;;
    --dry-run) MODE=dry-run ;;
    --stats) MODE=stats ;;
    --batch) BATCH="${2:?--batch needs a number}"; shift ;;
    --include-failed) INCLUDE_FAILED=1 ;;
    --priority) PRIORITY="${2:?--priority needs pending|pending_low}"; shift ;;
    -h|--help) sed -n '2,28p' "$0"; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
  shift
done

# 通过 stdin 传 SQL，避免 shell 引号地狱；-N -B = 无表头、tab 分隔。
mysql_q() {
  docker compose exec -T "$MYSQL_SVC" sh -c 'exec mysql -uroot -p"$MYSQL_ROOT_PASSWORD" "$0" -N -B' "$MYSQL_DB"
}
pg_q() {
  docker compose exec -T "$PG_SVC" sh -c 'exec psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tA'
}

status_filter="vector_status = 'done'"
if [ "$INCLUDE_FAILED" = "1" ]; then
  status_filter="vector_status in ('done','failed')"
fi

echo "[reindex] filter: $status_filter | mode=$MODE batch=$BATCH priority=$PRIORITY"

if [ "$MODE" = "stats" ]; then
  echo "--- MySQL cloud_files 状态分布 ---"
  printf "select coalesce(vector_status,'<null>') s, count(*) c from cloud_files group by vector_status order by c desc;\n" | mysql_q | awk -F'\t' '{printf "  %-12s %s\n", $1, $2}'
  echo "--- MySQL cloud_vector_tasks 状态分布 ---"
  printf "select status, count(*) c from cloud_vector_tasks group by status order by c desc;\n" | mysql_q | awk -F'\t' '{printf "  %-12s %s\n", $1, $2}'
  echo "--- PostgreSQL 向量表 ---"
  printf "select count(*) as chunks, count(distinct upload_uuid) as documents from cloud_drive_chunks;\n" | pg_q | awk -F'|' '{printf "  chunks=%s documents=%s\n", $1, $2}' || echo "  （查询失败：向量表未建或 app-ts 尚未启动过）"
  exit 0
fi

if [ "$MODE" = "dry-run" ]; then
  n=$(printf "select count(*) from cloud_files where $status_filter;\n" | mysql_q)
  echo "[reindex] 待重建文档数：$n（dry-run，未做任何改动）"
  echo "         确认后执行：scripts/reindex-cloud-vectors.sh --apply --batch $BATCH"
  exit 0
fi

total=$(printf "select count(*) from cloud_files where $status_filter;\n" | mysql_q)
echo "[reindex] 待重建总数：$total"
done_total=0
round=0
while :; do
  round=$((round + 1))
  # 单次 mysql 调用内：建会话级临时表 → 清 cloud_files 状态 → 重新入队 → 提交，
  # 原子完成「这一批」。临时表随连接消失，不会留任何 DDL。
  out=$(cat <<SQL | mysql_q
start transaction;
create temporary table _reindex_batch (upload_uuid varchar(64) primary key, uid bigint not null);
insert into _reindex_batch (upload_uuid, uid)
  select upload_uuid, uid from cloud_files where $status_filter order by id limit $BATCH;
update cloud_files f join _reindex_batch b on f.upload_uuid = b.upload_uuid
  set f.vector_status = null, f.content_hash = null, f.vector_chunk_count = 0, f.updated_at = now();
insert into cloud_vector_tasks (upload_uuid, uid, status, created_at, updated_at)
  select upload_uuid, uid, '$PRIORITY', now(), now() from _reindex_batch
  on duplicate key update
    status = if(status = 'processing', status, '$PRIORITY'),
    attempts = if(status = 'processing', attempts, 0),
    claimed_by = if(status = 'processing', claimed_by, null),
    claimed_at = if(status = 'processing', claimed_at, null),
    last_error = null,
    updated_at = now();
select count(*) from _reindex_batch;
commit;
SQL
  )
  n=$(printf '%s' "$out" | tail -n 1 | tr -d '[:space:]')
  if [ -z "$n" ] || [ "$n" = "0" ]; then
    echo "[reindex] 没有更多待重建文档，结束。"
    break
  fi
  done_total=$((done_total + n))
  echo "[reindex] round=$round batch=$n queued_total=$done_total"
done

echo "[reindex] 已入队 $done_total 个文档；worker 会异步重建。"
echo "          查看进度：scripts/reindex-cloud-vectors.sh --stats"
echo "          完成判据：--stats 里 PG chunks/documents 与 cloud_files done 计数一致。"
