#!/usr/bin/env bash
# deploy/k8s/bootstrap.sh — 一条命令准备并应用 MindBase K8s 部署。
#
# 把 docs/kubernetes/02-secrets-and-configmaps.md 里的机械步骤自动化：
#   .env → .env.k8s（K8s 协议转换）→ 命名空间 → Secret → TLS Secret
#   → ConfigMap → 数据节点标签 → kubectl apply -k
# 所有写操作均幂等（create --dry-run=client | apply），不删除资源、不轮换已有密钥。
#
# 用法：
#   bash deploy/k8s/bootstrap.sh                    # 最小部署：不含沙箱（推荐首次部署）
#   bash deploy/k8s/bootstrap.sh --with-sandbox     # 连同 app-sandbox（需先安装 OpenSandbox 运行时）
#   bash deploy/k8s/bootstrap.sh --database-node N  # 多节点集群：指定数据层节点
#   bash deploy/k8s/bootstrap.sh --skip-apply       # 只准备 Secret/ConfigMap/标签，不 apply 工作负载
#   bash deploy/k8s/bootstrap.sh --wait             # apply 后等待工作负载就绪
#   bash deploy/k8s/bootstrap.sh --refresh-env-k8s  # 从 .env 重新生成 .env.k8s
#   bash deploy/k8s/bootstrap.sh --skip-cert-gen    # 缺证书时不自动调用 docker compose 生成
#   bash deploy/k8s/bootstrap.sh --env-file FILE    # 指定 .env（默认 .env）
#   bash deploy/k8s/bootstrap.sh -h                 # 显示本帮助
#
# 前置：kubectl current-context 已指向目标集群；仓库根有 .env（bash scripts/init-env.sh 生成）。
# 若缺少开发证书：默认调用 docker compose 生成（cert-gen + cert-truststore）；--skip-cert-gen 时只提示。
# 切换是否包含沙箱不会删除集群里已经存在的资源（kubectl apply 不负责删除）。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

NS="mind-base"
WITH_SANDBOX=0
SKIP_APPLY=0
WAIT=0
REFRESH_ENV_K8S=0
SKIP_CERT_GEN=0
DATABASE_NODE=""
ENV_FILE=".env"
ENV_K8S_FILE=".env.k8s"

usage() {
  cat <<'EOF'
用法: bash deploy/k8s/bootstrap.sh [选项]

  --with-sandbox          连同 app-sandbox 部署（需先运行 deploy/k8s/40-sandbox/install.sh）
  --database-node NODE    多节点集群：指定数据层节点（默认单节点自动选择）
  --skip-apply            只创建 Secret/ConfigMap/标签，不 apply 工作负载
  --wait                  apply 后等待所有工作负载就绪（每项最多 300s）
  --refresh-env-k8s       从 .env 重新生成 .env.k8s
  --skip-cert-gen         证书缺失时不自动调用 docker compose 生成
  --env-file FILE         指定环境文件（默认 .env；K8s 转换结果写入 .env.k8s）
  -h, --help              显示本帮助
EOF
}

log()  { printf '\n== %s ==\n' "$*"; }
info() { printf '   %s\n' "$*"; }
warn() { printf '   WARN: %s\n' "$*" >&2; }
die()  { printf '\nERROR: %s\n' "$*" >&2; exit 1; }

while [ $# -gt 0 ]; do
  case "$1" in
    --with-sandbox) WITH_SANDBOX=1 ;;
    --database-node)
      [ $# -ge 2 ] || die "--database-node 需要一个节点名"
      DATABASE_NODE="$2"
      shift ;;
    --database-node=*) DATABASE_NODE="${1#*=}" ;;
    --skip-apply) SKIP_APPLY=1 ;;
    --wait) WAIT=1 ;;
    --refresh-env-k8s) REFRESH_ENV_K8S=1 ;;
    --skip-cert-gen) SKIP_CERT_GEN=1 ;;
    --env-file)
      [ $# -ge 2 ] || die "--env-file 需要一个文件路径"
      ENV_FILE="$2"
      shift ;;
    --env-file=*) ENV_FILE="${1#*=}" ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; die "未知参数：$1" ;;
  esac
  shift
done

command -v kubectl >/dev/null 2>&1 || die "需要 kubectl"
command -v awk >/dev/null 2>&1 || die "需要 awk"
CTX="$(kubectl config current-context 2>/dev/null || true)"
[ -n "$CTX" ] || die "kubectl 未设置 current-context。先执行 kubectl config use-context <name>"
SERVER="$(kubectl config view --minify -o jsonpath='{.clusters[0].cluster.server}' 2>/dev/null || true)"
log "目标集群"
info "context: $CTX${SERVER:+  ($SERVER)}"
info "namespace: $NS"

# ---------- 1. .env / .env.k8s ----------
log "1/6 环境变量"
[ -f "$ENV_FILE" ] || die "未找到 $ENV_FILE；先执行 bash scripts/init-env.sh 并补充第三方密钥"
if [ "$REFRESH_ENV_K8S" -eq 1 ] || [ ! -f "$ENV_K8S_FILE" ]; then
  umask 077
  # K8s 与 Compose 的协议差异只转换连接串：Redis 明文 6379、Mongo 去 tls=true。
  awk '
    { sub(/\r$/, "") }
    /^REDIS__URL=rediss:\/\// { sub(/^REDIS__URL=rediss:\/\//, "REDIS__URL=redis://") }
    /^MONGO__URI=/ {
      gsub(/&tls=true/, "")
      gsub(/\?tls=true/, "")
      gsub(/tls=true/, "")
      sub(/[?&]+$/, "")
    }
    { print }
  ' "$ENV_FILE" > "$ENV_K8S_FILE"
  info "已从 $ENV_FILE 生成 $ENV_K8S_FILE（Redis 明文、Mongo 去 TLS）"
elif [ "$ENV_FILE" -nt "$ENV_K8S_FILE" ]; then
  warn "$ENV_FILE 比 $ENV_K8S_FILE 新；如需同步请加 --refresh-env-k8s"
fi

grep -q '^REDIS__URL=redis://' "$ENV_K8S_FILE" || die "REDIS__URL 必须是 redis://（K8s Redis 为明文 6379）；可加 --refresh-env-k8s 重新生成"
if grep -Eq '^MONGO__URI=.*(tls|ssl)=true' "$ENV_K8S_FILE"; then
  die "MONGO__URI 不能带 tls=true（K8s Mongo 未启用 TLS）；可加 --refresh-env-k8s 重新生成"
fi

env_get() { awk -F= -v k="$1" '$1==k { sub(/^[^=]*=/, ""); print; exit }' "$ENV_K8S_FILE"; }

REQUIRED="APISIX_CONSUMER_KEY APISIX_MCP_KEY APISIX_SANDBOX_KEY CONTENT_MCP_SERVICE_KEY MYSQL_PASSWORD MYSQL_ROOT_PASSWORD RDBMS__URL MONGO_PASSWORD MONGO__URI REDIS_PASSWORD REDIS__URL POSTGRES__PASSWORD PAY_MYSQL_PASSWORD PAY_MYSQL_ROOT_PASSWORD MINIO_ACCESS_KEY MINIO_SECRET_KEY AI_GATEWAY__API_KEY APPADMIN__SEED__PASSWORD"
MISSING=""
for k in $REQUIRED; do
  if [ -z "$(env_get "$k")" ]; then MISSING="$MISSING $k"; fi
done
[ -z "$MISSING" ] || die "$ENV_K8S_FILE 缺少或为空：$MISSING（从 .env.example 补齐；不要轮换已有密钥）"

check_distinct() {
  [ "$(env_get "$1")" != "$(env_get "$2")" ] || die "$1 与 $2 相同；这些内部 key 必须互不相同"
}
check_distinct APISIX_CONSUMER_KEY APISIX_MCP_KEY
check_distinct APISIX_CONSUMER_KEY APISIX_SANDBOX_KEY
check_distinct APISIX_CONSUMER_KEY CONTENT_MCP_SERVICE_KEY
check_distinct APISIX_MCP_KEY APISIX_SANDBOX_KEY
check_distinct APISIX_MCP_KEY CONTENT_MCP_SERVICE_KEY
check_distinct APISIX_SANDBOX_KEY CONTENT_MCP_SERVICE_KEY
info "必需键检查通过（内部 key 互不相同）"

# ---------- 2. 证书与主密钥 ----------
log "2/6 证书与主密钥"
CERT_FILES="
secrets/certs/openresty/fullchain.pem
secrets/certs/openresty/privkey.pem
secrets/certs/openresty/dev-ca.crt
secrets/certs/apisix/server.crt
secrets/certs/apisix/server.key
secrets/certs/apisix/dev-ca.crt
secrets/certs/app-content/dev-ca.crt
secrets/certs/app-content/server.crt
secrets/certs/app-content/server.key
app-pay/certs/pay.crt
app-pay/certs/pay.key
app-pay/certs/ca.crt
app-pay/certs/truststore.p12
secrets/certs/postgres/server.crt
secrets/certs/postgres/server.key
secrets/certs/postgres/dev-ca.crt
"
missing_certs=""
for f in $CERT_FILES; do [ -f "$f" ] || missing_certs="$missing_certs $f"; done
if [ -n "$missing_certs" ]; then
  if [ "$SKIP_CERT_GEN" -eq 1 ]; then
    die "缺少证书：$missing_certs
可执行：docker compose build cert-gen app-pay && docker compose run --rm --no-deps cert-gen all && docker compose run --rm --no-deps cert-truststore"
  fi
  command -v docker >/dev/null 2>&1 || die "缺少证书且找不到 docker：$missing_certs"
  info "缺少开发证书，调用 docker compose 生成（首次可能数分钟）..."
  docker compose build cert-gen app-pay
  docker compose run --rm --no-deps cert-gen all
  docker compose run --rm --no-deps cert-truststore
  missing_certs=""
  for f in $CERT_FILES; do [ -f "$f" ] || missing_certs="$missing_certs $f"; done
  [ -z "$missing_certs" ] || die "证书生成后仍缺少：$missing_certs"
fi

if [ ! -s secrets/api_key_encryption_key ]; then
  warn "缺少 secrets/api_key_encryption_key，生成新的主密钥（仅适用于全新环境；旧数据将无法解密）"
  mkdir -p secrets
  umask 077
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -base64 32 > secrets/api_key_encryption_key
  else
    head -c 32 /dev/urandom | base64 > secrets/api_key_encryption_key
  fi
fi
info "证书与主密钥就绪"

# ---------- 3. Namespace / Secret ----------
log "3/6 Namespace 与 Secret"
kubectl apply -f deploy/k8s/00-namespace.yaml >/dev/null

apply_secret() {
  local name="$1"; shift
  kubectl -n "$NS" create secret generic "$name" "$@" --dry-run=client -o yaml | kubectl apply -f - >/dev/null
}
apply_configmap() {
  local name="$1"; shift
  kubectl -n "$NS" create configmap "$name" "$@" --dry-run=client -o yaml | kubectl apply -f - >/dev/null
}

apply_secret mindbase-env "--from-env-file=$ENV_K8S_FILE"
apply_secret api-key-encryption-key --from-file=api_key_encryption_key=secrets/api_key_encryption_key
apply_secret openresty-tls \
  --from-file=fullchain.pem=secrets/certs/openresty/fullchain.pem \
  --from-file=privkey.pem=secrets/certs/openresty/privkey.pem \
  --from-file=dev-ca.crt=secrets/certs/openresty/dev-ca.crt
apply_secret apisix-tls \
  --from-file=server.crt=secrets/certs/apisix/server.crt \
  --from-file=server.key=secrets/certs/apisix/server.key \
  --from-file=dev-ca.crt=secrets/certs/apisix/dev-ca.crt
apply_secret app-board-certs \
  --from-file=dev-ca.crt=secrets/certs/app-content/dev-ca.crt \
  --from-file=server.crt=secrets/certs/app-content/server.crt \
  --from-file=server.key=secrets/certs/app-content/server.key
apply_secret app-pay-tls \
  --from-file=pay.crt=app-pay/certs/pay.crt \
  --from-file=pay.key=app-pay/certs/pay.key \
  --from-file=ca.crt=app-pay/certs/ca.crt \
  --from-file=truststore.p12=app-pay/certs/truststore.p12
apply_secret postgres-tls \
  --from-file=server.crt=secrets/certs/postgres/server.crt \
  --from-file=server.key=secrets/certs/postgres/server.key \
  --from-file=dev-ca.crt=secrets/certs/postgres/dev-ca.crt
if [ -f secrets/certs/app-content-mcp/server.crt ] && [ -f secrets/certs/app-content-mcp/server.key ] && [ -f secrets/certs/app-content-mcp/dev-ca.crt ]; then
  apply_secret app-content-mcp-certs \
    --from-file=dev-ca.crt=secrets/certs/app-content-mcp/dev-ca.crt \
    --from-file=server.crt=secrets/certs/app-content-mcp/server.crt \
    --from-file=server.key=secrets/certs/app-content-mcp/server.key
fi
info "已应用 mindbase-env、主密钥、TLS Secret"

# ---------- 4. ConfigMap ----------
log "4/6 组件 ConfigMap"
apply_configmap mysql-init-sql --from-file=system.sql=db/system.sql
apply_configmap mysql-conf \
  --from-file=00-base.cnf=deploy/config/mysql/conf.d/00-base.cnf \
  --from-file=95-binlog.cnf=deploy/config/mysql/conf.d/95-binlog.cnf \
  --from-file=entrypoint.sh=deploy/config/mysql/entrypoint-autosize.sh
apply_configmap mongo-conf \
  --from-file=mongod.tmpl.conf=deploy/config/mongodb/mongod.tmpl.conf \
  --from-file=entrypoint.sh=deploy/config/mongodb/entrypoint-autosize.sh
apply_configmap redis-conf \
  --from-file=redis.conf=deploy/config/redis/redis.plain.conf \
  --from-file=entrypoint.sh=deploy/config/redis/entrypoint-autosize.sh
apply_configmap postgres-conf \
  --from-file=postgresql.conf=deploy/config/postgresql/postgresql.conf \
  --from-file=pg_hba.conf=deploy/config/postgresql/pg_hba.conf \
  --from-file=01-vector.sql=deploy/config/postgresql/init/01-vector.sql
apply_configmap apisix-config \
  --from-file=config.yaml=apisix/config.k8s.yaml \
  --from-file=apisix.yaml.template=apisix/apisix.yaml.template \
  --from-file=render-config.sh=apisix/render-config.sh
apply_configmap openresty-conf \
  --from-file=nginx.conf=openresty/nginx.conf \
  --from-file=locations.conf=openresty/locations.conf \
  --from-file=public-page-cache.conf=openresty/public-page-cache.conf
apply_configmap openresty-lua --from-file=openresty/lua
info "已应用 8 个组件 ConfigMap"

# ---------- 5. 数据节点标签 ----------
log "5/6 数据层节点"
if [ -z "$DATABASE_NODE" ]; then
  NODES="$(kubectl get nodes -o jsonpath='{range .items[*]}{.metadata.name}{"\n"}{end}' 2>/dev/null || true)"
  COUNT="$(printf '%s\n' "$NODES" | grep -c . || true)"
  [ "$COUNT" -gt 0 ] || die "kubectl 无法读取节点列表"
  if [ "$COUNT" -eq 1 ]; then
    DATABASE_NODE="$(printf '%s\n' "$NODES" | head -n 1)"
  else
    die "多节点集群：请用 --database-node <节点名> 指定数据层节点（可选：$(printf '%s' "$NODES" | tr '\n' ' ')）"
  fi
fi
kubectl get node "$DATABASE_NODE" >/dev/null 2>&1 || die "节点不存在或不可访问：$DATABASE_NODE"
kubectl label node "$DATABASE_NODE" mindbase.io/database=true --overwrite >/dev/null
info "数据层固定到节点 $DATABASE_NODE（label mindbase.io/database=true）"

# ---------- 6. 应用清单 ----------
log "6/6 应用清单"
if [ "$WITH_SANDBOX" -eq 1 ]; then
  kubectl -n "$NS" get secret opensandbox-api-key >/dev/null 2>&1 || die "启用沙箱需先安装 OpenSandbox 运行时（会创建 opensandbox-api-key）：bash deploy/k8s/40-sandbox/install.sh"
  KUSTOMIZE_DIR="deploy/k8s"
  info "包含 app-sandbox（OpenSandbox 运行时）"
else
  KUSTOMIZE_DIR="deploy/k8s-overlays/minimal"
  info "最小部署：不包含 app-sandbox，app-ts 的 SANDBOX__ENABLED=false"
fi
if [ "$SKIP_APPLY" -eq 1 ]; then
  info "--skip-apply：跳过 kubectl apply -k $KUSTOMIZE_DIR"
else
  kubectl apply -k "$KUSTOMIZE_DIR"
  if [ "$WAIT" -eq 1 ]; then
    info "等待工作负载就绪（每项最多 300s）..."
    for kind in statefulset deployment; do
      for res in $(kubectl -n "$NS" get "$kind" -o name 2>/dev/null || true); do
        kubectl -n "$NS" rollout status "$res" --timeout=300s || warn "未在 300s 内就绪：$res"
      done
    done
  fi
fi

log "完成"
if [ "$SKIP_APPLY" -ne 1 ]; then
  info "kubectl -n $NS get pods,pvc -o wide"
  info "kubectl -n $NS get svc nginx          # EXTERNAL-IP = 入口地址"
fi
if [ -z "$(env_get AI_GATEWAY__BASE_URL)" ]; then
  info "提示：未设置 AI_GATEWAY__BASE_URL，默认使用集群内 http://higress:8080/v1；Higress 在集群外时请在 .env 设置后重跑本脚本。"
fi
info "管理台初始账号 admin；密码见 .env 的 APPADMIN__SEED__PASSWORD（首次登录强制改密）。"
info "修改 .env 后重跑本脚本会更新 Secret/ConfigMap；随后需 rollout restart 相关工作负载才生效。"
