#!/usr/bin/env bash
# drop-bilibili-data.sh — permanently delete the Bilibili domain data.
#
# !! IRREVERSIBLE !!  The user approved deletion without archive/rollback.
# There is no restore path in this script. Snapshot MySQL/Mongo volumes first
# if the operator needs an escape hatch.
#
# What it deletes (in this order):
#   1) MySQL mind_base  : collection / favorite_folders / video /
#                         video_versions / arc_meta / async_tasks /
#                         quiz_task / quiz_task_answer / task_quiz_* (via
#                         db/migrations/20261205_drop_bilibili.sql)
#   2) MySQL app_task   : whole database (scheduler mirror); skipped when the
#                         app-task-mysql container is no longer part of the stack.
#   3) Mongo mind_base  : asr_documents, task_quiz_questions
#      Mongo mind_base_ts: vec_pages, vec_tasks, kg_* (kg_docs/kg_builds/...)
#   4) Milvus           : bilibili_videos, kg_entities   (cloud_drive is KEPT)
#   5) Neo4j            : wipe every node/relationship, then STOP the service.
#   6) optional         : --purge-volumes removes mysql/mongo/milvus/neo4j
#                         data volumes after the stack is down.
#
# Prerequisites: docker compose stack for the data layer is running; run from the
# repository root. Credentials are read from the containers' own env (never
# printed). Use --dry-run to print the actions; --yes to actually execute.
#
# Usage:
#   scripts/drop-bilibili-data.sh --dry-run
#   scripts/drop-bilibili-data.sh --yes
#   scripts/drop-bilibili-data.sh --yes --purge-volumes
#
# Exit codes: 0 success, 1 precondition/confirmation failure, 2 runtime failure.

set -euo pipefail

COMPOSE="docker compose"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# Every drop_*.sql migration is applied in lexical (date) order; later waves may
# add more (e.g. quiz bvid columns). Keep the glob in sync with db/migrations/.
MIGRATIONS=()
while IFS= read -r f; do MIGRATIONS+=("$f"); done < <(ls -1 "$ROOT"/db/migrations/*drop_*.sql 2>/dev/null | sort)

ASSUME_YES=0
PURGE_VOLUMES=0
DRY_RUN=0

for arg in "$@"; do
  case "$arg" in
    --yes) ASSUME_YES=1 ;;
    --purge-volumes) PURGE_VOLUMES=1 ;;
    --dry-run) DRY_RUN=1 ;;
    -h|--help)
      sed -n '2,40p' "$0"
      exit 0
      ;;
    *)
      echo "unknown argument: $arg (use --yes / --dry-run / --purge-volumes)" >&2
      exit 1
      ;;
  esac
done

if [ "${#MIGRATIONS[@]}" -eq 0 ]; then
  echo "ERROR: no db/migrations/*drop_*.sql found under $ROOT/db/migrations" >&2
  exit 2
fi
for m in "${MIGRATIONS[@]}"; do
  if [ ! -f "$m" ]; then
    echo "ERROR: missing migration: $m" >&2
    exit 2
  fi
done

run() {
  if [ "$DRY_RUN" = "1" ]; then
    echo "[dry-run] $*"
  else
    echo "+ $*"
    "$@"
  fi
}

# compose_exec <service> <shell-snippet...>: run inside a running service,
# inheriting the container env (so secrets never hit the host command line).
compose_exec() {
  local service="$1"; shift
  if [ "$DRY_RUN" = "1" ]; then
    echo "[dry-run] $COMPOSE exec -T $service $*"
    return 0
  fi
  local cid
  cid="$($COMPOSE ps -q "$service" 2>/dev/null || true)"
  if [ -z "$cid" ]; then
    echo "WARN: service '$service' is not running — skipping" >&2
    return 0
  fi
  echo "+ $COMPOSE exec -T $service $*"
  $COMPOSE exec -T "$service" "$@"
}

echo "=== MindBase Bilibili data deletion (IRREVERSIBLE) ==="
echo "repo      : $ROOT"
echo "migrations:"; for m in "${MIGRATIONS[@]}"; do echo "            $(basename "$m")"; done
echo "mode      : $([ "$DRY_RUN" = "1" ] && echo dry-run || echo execute)"
if [ "$ASSUME_YES" != "1" ] && [ "$DRY_RUN" != "1" ]; then
  echo "refusing to continue without --yes (this deletes production data)" >&2
  exit 1
fi

# ── 1. MySQL: Bilibili tables + unusable OAuth rows (each migration in order) ─
echo "--- [1/5] MySQL mind_base: apply drop migrations ---"
for m in "${MIGRATIONS[@]}"; do
  if [ "$DRY_RUN" = "1" ]; then
    echo "[dry-run] $COMPOSE exec -T mysql mysql -uroot ... ${MYSQL_DATABASE:-mind_base} < $(basename "$m")"
  else
    $COMPOSE exec -T mysql sh -c 'exec mysql -uroot -p"$MYSQL_ROOT_PASSWORD" "$MYSQL_DATABASE"' < "$m"
    echo "applied: $(basename "$m")"
  fi
done

# ── 2. MySQL app_task: scheduler mirror database ────────────────────────────
echo "--- [2/5] MySQL app_task: DROP DATABASE IF EXISTS app_task ---"
if [ -n "$($COMPOSE ps -q app-task-mysql 2>/dev/null || true)" ]; then
  compose_exec app-task-mysql sh -c 'exec mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -e "DROP DATABASE IF EXISTS app_task"'
  echo "app_task database dropped."
else
  echo "skip: app-task-mysql container not in this stack (already removed)"
fi

# ── 3. Mongo: ASR / vectorization / KG collections ──────────────────────────
echo "--- [3/5] Mongo: drop asr/task-quiz/vec/kg collections ---"
mongo_eval() {
  local db="$1" js="$2"
  compose_exec mongo sh -c 'mongosh --quiet --tls --tlsAllowInvalidCertificates -u "$MONGO_INITDB_ROOT_USERNAME" -p "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin "$1" --eval "$2"' _ "$db" "$js"
}
mongo_eval mind_base 'db.asr_documents.drop(); db.task_quiz_questions.drop();'
mongo_eval mind_base_ts '["vec_pages","vec_tasks"].forEach(c=>db.getCollection(c).drop()); db.getCollectionNames().filter(n=>n.startsWith("kg_")).forEach(n=>db.getCollection(n).drop());'

# ── 4. Milvus: drop two collections, keep cloud_drive ───────────────────────
echo "--- [4/5] Milvus: drop bilibili_videos + kg_entities (cloud_drive kept) ---"
# Milvus RESTful API (proxy.http.port, default 9091 in this stack). The gRPC
# port 19530 is NOT the REST endpoint; set MILVUS_URI explicitly if you expose
# a different proxy REST port. When REST is disabled (proxy.http.port empty),
# the drop below 404s — drop the two collections with the Milvus SDK instead
# (app-ts ships @zilliz/milvus2-sdk-node; database must be mind_base_ts).
MILVUS_URI="${MILVUS_URI:-http://127.0.0.1:9091}"
MILVUS_AUTH_ARGS=()
if [ -n "${MILVUS_TOKEN:-}" ]; then
  MILVUS_AUTH_ARGS=(-H "Authorization: Bearer $MILVUS_TOKEN")
fi
for collection in bilibili_videos kg_entities; do
  if [ "$DRY_RUN" = "1" ]; then
    echo "[dry-run] curl -X POST $MILVUS_URI/v2/vectordb/collections/drop -d {\"collectionName\":\"$collection\"}"
    continue
  fi
  # ignoreNotFound: a repeated run (or an already-clean DB) is not an error.
  curl -fsS -X POST "$MILVUS_URI/v2/vectordb/collections/drop" \
    ${MILVUS_AUTH_ARGS[@]+"${MILVUS_AUTH_ARGS[@]}"} \
    -H 'Content-Type: application/json' \
    -d "{\"collectionName\":\"$collection\",\"ignoreNotFound\":true}" >/dev/null \
    && echo "milvus collection dropped: $collection" \
    || echo "WARN: milvus drop failed for $collection (check MILVUS_URI / token)" >&2
done

# ── 5. Neo4j: wipe graph, then stop the service ────────────────────────────
echo "--- [5/5] Neo4j: delete all nodes/relationships, then stop service ---"
if [ -n "$($COMPOSE ps -q neo4j 2>/dev/null || true)" ]; then
  compose_exec neo4j cypher-shell -u neo4j -p "${NEO4J_PASSWORD:?set NEO4J_PASSWORD to wipe the graph}" "MATCH (n) DETACH DELETE n"
  if [ "$DRY_RUN" = "1" ]; then
    echo "[dry-run] $COMPOSE stop neo4j"
  else
    $COMPOSE stop neo4j
    echo "Neo4j cleared and stopped."
  fi
else
  echo "skip: neo4j container not in this stack (KG service removed)"
fi

# ── optional: purge data volumes ───────────────────────────────────────────
if [ "$PURGE_VOLUMES" = "1" ]; then
  echo "--- optional: purge data volumes (after stack is down) ---"
  if [ "$ASSUME_YES" != "1" ] && [ "$DRY_RUN" != "1" ]; then
    echo "refusing --purge-volumes without --yes" >&2
    exit 1
  fi
  echo "note: volumes are removed from project '${COMPOSE_PROJECT_NAME:-mindbase}'; stop the stack first (docker compose down --remove-orphans)."
  PROJECT="${COMPOSE_PROJECT_NAME:-mindbase}"
  for key in mysql_data mongo_data milvus_data neo4j_data; do
    vol="${PROJECT}_${key}"
    if [ "$DRY_RUN" = "1" ]; then
      echo "[dry-run] docker volume rm -f $vol"
      continue
    fi
    if docker volume inspect "$vol" >/dev/null 2>&1; then
      docker volume rm -f "$vol"
      echo "volume removed: $vol"
    else
      echo "skip: volume not found: $vol"
    fi
  done
fi

echo "=== DONE — Bilibili data deleted. Restart app services only after a fresh deploy. ==="
