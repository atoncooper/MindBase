#!/usr/bin/env bash
# ================================================================
# server1（边缘层）一键启动：证书 -> etcd -> minio -> apisix -> frontend -> openresty（网络别名 nginx）
# 前提：仓库在本机 deploy/docker 的上两级（../../）；swarm 已建；overlay 已创建
#   docker network create -d overlay --attachable mind-base-overlay
# 用法：bash start-frontend.sh [--pull]
#   --pull  先拉取各服务最新镜像再 up（合并代码后更新容器用）；默认不拉取
#           （pull_policy: missing 下 up -d 不会以新 :latest 重建容器）。
# ================================================================
set -uo pipefail
cd "$(dirname "$0")"

PULL=0
for a in "$@"; do [ "$a" = "--pull" ] && PULL=1; done

# compose 插值变量来自 .env（软链到仓库根）
[ -e .env ] || ln -sf ../../.env .env

docker network inspect mind-base-overlay >/dev/null 2>&1 \
  || echo "⚠️  overlay 网络 mind-base-overlay 不存在：docker network create -d overlay --attachable mind-base-overlay"

up() {
  if [ "$PULL" = "1" ]; then
    printf '[pull]  %s\n' "$2"
    docker compose --env-file ../../.env -f "$1" pull "$2" \
      || echo "⚠️  $2 镜像拉取失败（Hub 不可达？）——继续使用本地镜像"
  fi
  docker compose --env-file ../../.env -f "$1" up -d "$2"
}

wait_ready() { # 容器名 [超时秒]
  local c="$1" t="${2:-180}" i=0 st=""
  printf '[wait] %-28s ' "$c"
  while [ "$i" -lt "$t" ]; do
    st=$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$c" 2>/dev/null || echo missing)
    case "$st" in
      healthy|running) echo "OK ($st)"; return 0 ;;
    esac
    sleep 3; i=$((i+3))
  done
  echo "TIMEOUT(last=$st) —— docker logs $c 排查"; return 0
}

echo "==> [1/6] 证书（Subject 完整；改 MB_CERT_HOST 后自动按新 SAN 重签，或 MB_CERT_FORCE=1 全量重签）"
docker compose --env-file ../../.env -f 00-certs.yml up cert-gen

echo "==> [2/6] etcd"
up 11-etcd.yml etcd;                 wait_ready mind-base-etcd

echo "==> [3/6] minio"
up 12-minio.yml minio;               wait_ready mind-base-minio

echo "==> [4/6] apisix"
up 13-apisix.yml apisix;             wait_ready mind-base-apisix 120

echo "==> [5/6] frontend"
up 10-frontend.yml frontend;         wait_ready mind-base-frontend 120

echo "==> [6/6] openresty"
up 14-openresty.yml openresty;       wait_ready mind-base-openresty 60

echo
echo "✅ server1 边缘层完成。"
echo "   浏览器不弹警告：把 secrets/certs/openresty/dev-ca.crt 导入系统/浏览器『受信任的根证书颁发机构』"
echo "   （Subject/SAN 由 .env 的 MB_CERT_HOST / MB_CERT_EXTRA_SAN 控制）"
docker ps --format 'table {{.Names}}	{{.Status}}	{{.Ports}}'
