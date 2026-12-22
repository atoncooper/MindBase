#!/usr/bin/env bash
# wsl-lab-preflight.sh — MindBase WSL 实验集群只读预检（Gate 0/1 证据）
#
# 适用：docs/kubernetes/06-wsl-lab-enterprise-playbook.md 描述的 WSL2 + libvirt
#       三 VM kubeadm 实验集群（k8s-cp / k8s-worker1 / k8s-worker2）。
# 特性：只读。不 apply、不创建/修改 Secret、不写仓库文件、不打印任何密钥值。
# 用法：
#   bash deploy/k8s/wsl-lab-preflight.sh --env-file .env.lab
#   bash deploy/k8s/wsl-lab-preflight.sh --env-file .env.lab --database-node k8s-worker1
#   bash deploy/k8s/wsl-lab-preflight.sh --env-file .env.lab --skip-gateway
# 退出码：0 = 没有 FAIL（可能有 WARN）；1 = 有 FAIL；2 = 参数错误。
set -u

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT" || exit 2

ENV_FILE=".env.lab"
DATABASE_NODE="k8s-worker1"
SKIP_GATEWAY=0
NS="mind-base"

usage() {
  cat <<'EOF'
用法: bash deploy/k8s/wsl-lab-preflight.sh [选项]
  --env-file FILE        lab 专用环境文件（默认 .env.lab；不要传生产 .env）
  --database-node NODE   数据节点名（默认 k8s-worker1）
  --skip-gateway         跳过 AI 网关可达性探测（验收前必须补测）
  -h, --help             显示帮助

只读检查；不打印密钥值。任何 FAIL 都应在 Gate 2 部署前清零。
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --env-file)
      [ $# -ge 2 ] || { echo "--env-file 需要路径" >&2; exit 2; }
      ENV_FILE="$2"; shift 2 ;;
    --env-file=*) ENV_FILE="${1#*=}"; shift ;;
    --database-node)
      [ $# -ge 2 ] || { echo "--database-node 需要节点名" >&2; exit 2; }
      DATABASE_NODE="$2"; shift 2 ;;
    --database-node=*) DATABASE_NODE="${1#*=}"; shift ;;
    --skip-gateway) SKIP_GATEWAY=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "未知参数：$1" >&2; usage >&2; exit 2 ;;
  esac
done

PASS=0
WARN=0
FAIL=0
ok()   { PASS=$((PASS + 1)); printf '  [PASS] %s\n' "$*"; }
warn() { WARN=$((WARN + 1)); printf '  [WARN] %s\n' "$*"; }
fail() { FAIL=$((FAIL + 1)); printf '  [FAIL] %s\n' "$*"; }
section() { printf '\n== %s ==\n' "$*"; }

printf 'MindBase WSL lab preflight — repo: %s\n' "$ROOT"
printf 'env-file: %s | database-node: %s | namespace: %s\n' "$ENV_FILE" "$DATABASE_NODE" "$NS"

# ---------------------------------------------------------------------------
section "1. 工具、上下文与集群健康（只读）"
# ---------------------------------------------------------------------------
if command -v kubectl >/dev/null 2>&1; then
  ok "kubectl 已安装：$(kubectl version --client 2>/dev/null | head -n 1)"
else
  fail "未找到 kubectl（请在 WSL Ubuntu 内执行本脚本）"
fi

CTX="$(kubectl config current-context 2>/dev/null || true)"
SERVER="$(kubectl config view --minify -o jsonpath='{.clusters[0].cluster.server}' 2>/dev/null || true)"
if [ -n "$CTX" ]; then
  ok "current-context: $CTX ($SERVER)"
else
  fail "kubectl 未设置 current-context；先配置 ~/.kube/config"
fi

CLUSTER_OK=0
if NODES_OUT="$(kubectl get nodes --no-headers 2>/dev/null)"; then
  CLUSTER_OK=1
  NODE_TOTAL="$(printf '%s\n' "$NODES_OUT" | grep -c . || true)"
  NODE_READY="$(printf '%s\n' "$NODES_OUT" | awk '$2=="Ready"{n++} END{print n+0}')"
  if [ "$NODE_TOTAL" -ge 3 ] && [ "$NODE_READY" -eq "$NODE_TOTAL" ]; then
    ok "节点 Ready: $NODE_READY/$NODE_TOTAL"
  else
    fail "节点未全部 Ready: $NODE_READY/$NODE_TOTAL —— 保持 WSL 常驻并等待 2–4 分钟后再跑（playbook §4.1）"
  fi
else
  fail "Kubernetes API 不可达：WSL 可能刚被回收/重启。先保持 WSL 常驻并等待集群收敛（playbook §4.1）"
fi

if [ "$CLUSTER_OK" -eq 1 ]; then
  check_ns_pods() {
    ns="$1"; desc="$2"
    outp="$(kubectl -n "$ns" get pods --no-headers 2>/dev/null || true)"
    total="$(printf '%s\n' "$outp" | grep -c . || true)"
    if [ "$total" -eq 0 ]; then
      fail "$desc: namespace $ns 没有 Pod"
      return
    fi
    bad="$(printf '%s\n' "$outp" | awk '$3!="Running" && $3!="Completed"{n++} END{print n+0}')"
    if [ "$bad" -eq 0 ]; then
      ok "$desc 正常（$total 个 Pod 均 Running/Completed）"
    else
      fail "$desc: $bad/$total 个 Pod 非 Running（kubectl -n $ns get pods -o wide）"
    fi
  }
  check_ns_pods kube-flannel "CNI Flannel"
  check_ns_pods metallb-system "MetalLB (controller+speaker)"
  check_ns_pods local-path-storage "local-path-provisioner"
  if kubectl -n kube-system get deploy coredns >/dev/null 2>&1; then
    DNS_READY="$(kubectl -n kube-system get deploy coredns -o jsonpath='{.status.readyReplicas}' 2>/dev/null || true)"
    DNS_WANT="$(kubectl -n kube-system get deploy coredns -o jsonpath='{.spec.replicas}' 2>/dev/null || true)"
    if [ -n "$DNS_READY" ] && [ "$DNS_READY" = "$DNS_WANT" ]; then
      ok "CoreDNS Ready: $DNS_READY/$DNS_WANT"
    else
      fail "CoreDNS 未全部 Ready（ready=$DNS_READY want=$DNS_WANT）"
    fi
  else
    fail "未找到 kube-system/deployment/coredns"
  fi

  MS="$(kubectl get apiservice v1beta1.metrics.k8s.io -o jsonpath='{.status.conditions[?(@.type=="Available")].status}' 2>/dev/null || true)"
  if [ "$MS" = "True" ]; then
    ok "metrics-server 可用（HPA 可工作）"
  else
    fail "metrics-server 不可用：app-cloud HPA 不会扩缩；先按 playbook §5.2 安装并验证 kubectl top nodes"
  fi

  SC_LINE="$(kubectl get storageclass 2>/dev/null | awk '$1=="local-path" && /\(default\)/{print; exit}')"
  if [ -n "$SC_LINE" ]; then
    ok "默认 StorageClass local-path 存在"
  else
    fail "没有名为 local-path 的默认 StorageClass（清单 PVC 未指定 storageClassName）"
  fi
  RECLAIM="$(kubectl get sc local-path -o jsonpath='{.reclaimPolicy}' 2>/dev/null || true)"
  if [ "$RECLAIM" = "Delete" ]; then
    warn "local-path reclaimPolicy=Delete：删除 PVC = provisioner rm -rf 本地卷；上线前必须有集群外备份/恢复演练"
  fi

  if kubectl get node "$DATABASE_NODE" >/dev/null 2>&1; then
    ok "数据节点存在：$DATABASE_NODE"
    LABELED="$(kubectl get nodes -l mindbase.io/database=true --no-headers 2>/dev/null | awk '{print $1}' | tr '\n' ' ' | sed 's/ *$//')"
    if [ "$LABELED" = "$DATABASE_NODE" ]; then
      ok "mindbase.io/database=true 仅标注在 $DATABASE_NODE"
    elif [ -z "$LABELED" ]; then
      warn "尚未给数据节点打标；bootstrap --database-node $DATABASE_NODE 会打标（确认只标一个）"
    else
      fail "mindbase.io/database=true 标注在 [$LABELED]，应只标 $DATABASE_NODE；多标会把 6 个数据 StatefulSet 分散/混淆"
    fi
    TAINTS="$(kubectl get node "$DATABASE_NODE" -o jsonpath='{range .spec.taints[*]}{.key}={.value}:{.effect} {end}' 2>/dev/null || true)"
    case "$TAINTS" in
      *"dedicated=database:NoSchedule"*)
        fail "数据节点带 dedicated=database:NoSchedule：local-path helper Pod 只容忍 disk-pressure，PVC 将无法创建。本 lab 请移除污点（kubectl taint node $DATABASE_NODE dedicated-），或先给 local-path-config 的 helperPod 增加该容忍" ;;
      *) ok "数据节点未加 dedicated=database 污点（避免 local-path helper 无法调度）" ;;
    esac
    EPH="$(kubectl get node "$DATABASE_NODE" -o jsonpath='{.status.allocatable.ephemeral-storage}' 2>/dev/null || echo 0)"
    case "$EPH" in
      ''|*[!0-9]*) warn "无法读取 $DATABASE_NODE 的 ephemeral-storage" ;;
      *)
        EPH_GI="$(awk -v b="$EPH" 'BEGIN{printf "%.1f", b/1073741824}')"
        if awk -v b="$EPH" 'BEGIN{exit !(b >= 102005473280)}'; then
          ok "数据节点 allocatable ephemeral-storage=$EPH_GI GiB，可容纳 75GiB PVC 与余量"
        else
          fail "数据节点 allocatable ephemeral-storage=$EPH_GI GiB < 95GiB：放不下 75GiB PVC + 镜像/日志安全余量"
        fi ;;
    esac
  else
    fail "数据节点不存在：$DATABASE_NODE（kubectl get nodes 查看实际名称后传 --database-node）"
  fi

  if kubectl get ns "$NS" >/dev/null 2>&1; then
    warn "namespace $NS 已存在：若不是首次部署/断点续部署，先读 playbook §10；不要重复生成密钥"
  else
    ok "namespace $NS 尚未创建（首次部署）"
  fi

  if RENDER="$(kubectl kustomize deploy/k8s-overlays/minimal 2>&1)"; then
    DOCS="$(printf '%s\n' "$RENDER" | grep -c '^kind: ' || true)"
    DEPS="$(printf '%s\n' "$RENDER" | grep -c '^kind: Deployment$' || true)"
    STS="$(printf '%s\n' "$RENDER" | grep -c '^kind: StatefulSet$' || true)"
    ok "最小 overlay 渲染成功：$DOCS 个资源，$DEPS Deployment / $STS StatefulSet"
    if [ "$DEPS" -ne 10 ] || [ "$STS" -ne 6 ]; then
      warn "渲染数量与 2026-12-21 基线（38 docs / 10 Deploy / 6 STS）不同；确认是否已修改清单/overlay"
    fi
    LATEST="$(printf '%s\n' "$RENDER" | grep -cE '^[[:space:]]+image: .*:latest([[:space:]]|$)' || true)"
    if [ "$LATEST" -gt 0 ]; then
      warn "最小 overlay 仍有 $LATEST 个 :latest 镜像；按 playbook §4.4 固定版本/digest（前端必须换成带正确 build args 的新镜像）"
    else
      ok "渲染结果无 :latest 镜像"
    fi
  else
    fail "kubectl kustomize deploy/k8s-overlays/minimal 失败：$(printf '%s' "$RENDER" | head -n 2 | tr '\n' ' ')"
  fi
fi

# ---------------------------------------------------------------------------
section "2. 环境文件隔离与必需密钥（不打印任何值）"
# ---------------------------------------------------------------------------
ABS_ENV="$ENV_FILE"
case "$ABS_ENV" in
  /*) ;;
  *) ABS_ENV="$ROOT/$ENV_FILE" ;;
esac

env_get() {
  awk -F= -v k="$1" '$1==k { sub(/^[^=]*=/, ""); sub(/\r$/, ""); print; exit }' "$ABS_ENV" 2>/dev/null
}

if [ ! -f "$ABS_ENV" ]; then
  fail "未找到环境文件 $ENV_FILE：从 .env.example 生成独立的 .env.lab（不要复用生产 .env；playbook §4.3）"
else
  MODE="$(stat -c '%a' "$ABS_ENV" 2>/dev/null || echo '???')"
  case "$MODE" in
    600|400) ok "环境文件权限 $MODE" ;;
    *) warn "环境文件权限为 $MODE：建议放 WSL ext4 私有工作区并 chmod 600（/mnt/d 的 drvfs 通常恒为 777）" ;;
  esac

  REQUIRED_KEYS="APISIX_CONSUMER_KEY APISIX_MCP_KEY APISIX_SANDBOX_KEY CONTENT_MCP_SERVICE_KEY MYSQL_PASSWORD MYSQL_ROOT_PASSWORD RDBMS__URL MONGO_PASSWORD MONGO__URI REDIS_PASSWORD REDIS__URL POSTGRES__PASSWORD PAY_MYSQL_PASSWORD PAY_MYSQL_ROOT_PASSWORD MINIO_ACCESS_KEY MINIO_SECRET_KEY AI_GATEWAY__API_KEY APPADMIN__SEED__PASSWORD APP_CLOUD_ATTEST_SECRET PAY_INTERNAL_KEY PAY_READONLY_KEY PAY_OPS_KEY"
  MISSING=""
  for k in $REQUIRED_KEYS; do
    [ -n "$(env_get "$k")" ] || MISSING="$MISSING $k"
  done
  if [ -n "$MISSING" ]; then
    fail "lab 必需键缺失/为空：$MISSING"
  else
    ok "lab 必需键全部非空（22 项）"
  fi

  DUP=""
  for a in APISIX_CONSUMER_KEY APISIX_MCP_KEY APISIX_SANDBOX_KEY PAY_READONLY_KEY PAY_OPS_KEY; do
    for b in APISIX_CONSUMER_KEY APISIX_MCP_KEY APISIX_SANDBOX_KEY PAY_READONLY_KEY PAY_OPS_KEY PAY_INTERNAL_KEY; do
      [ "$a" = "$b" ] && continue
      va="$(env_get "$a")"; vb="$(env_get "$b")"
      if [ -n "$va" ] && [ "$va" = "$vb" ]; then
        case " $DUP " in *" $a=$b "*) ;; *) DUP="$DUP $a=$b" ;; esac
      fi
    done
  done
  if [ -n "$DUP" ]; then
    fail "APISIX/PAY 密钥重复：$DUP（APISIX standalone 会按 key 互相覆盖 consumer；应全部独立随机）"
  else
    ok "APISIX/PAY 消费与内部密钥互不相同"
  fi

  ATTEST="$(env_get APP_CLOUD_ATTEST_SECRET)"
  if [ "${#ATTEST}" -ge 32 ]; then
    ok "APP_CLOUD_ATTEST_SECRET 长度足够（≥32 字节；app-cloud 2 副本共享，分享校验不会随机失败）"
  else
    fail "APP_CLOUD_ATTEST_SECRET 太短（<32 字节）：app-cloud 会回退 boot-random，2 副本下公开分享 attest 会跨副本失败"
  fi

  WEAK=""
  for k in MYSQL_PASSWORD MYSQL_ROOT_PASSWORD PAY_MYSQL_PASSWORD PAY_MYSQL_ROOT_PASSWORD MONGO_PASSWORD REDIS_PASSWORD POSTGRES__PASSWORD MINIO_SECRET_KEY APPADMIN__SEED__PASSWORD AI_GATEWAY__API_KEY APISIX_CONSUMER_KEY APISIX_MCP_KEY APISIX_SANDBOX_KEY CONTENT_MCP_SERVICE_KEY PAY_INTERNAL_KEY PAY_READONLY_KEY PAY_OPS_KEY APP_CLOUD_ATTEST_SECRET; do
    v="$(env_get "$k")"
    if [ -n "$v" ] && [ "${#v}" -lt 24 ]; then WEAK="$WEAK $k"; fi
  done
  if [ -n "$WEAK" ]; then
    warn "以下密钥长度 < 24，建议首次部署前换成随机值并同步 DSN：$WEAK"
  else
    ok "关键密钥长度均 ≥ 24"
  fi

  check_dsn() {
    key="$1"; pass_key="$2"
    pass="$(env_get "$pass_key")"; dsn="$(env_get "$key")"
    if [ -z "$dsn" ] || [ -z "$pass" ]; then return; fi
    case "$dsn" in
      *"$pass"*) ok "$key 与 $pass_key 一致" ;;
      *) fail "$key 中未包含当前 $pass_key 值：轮换密码后未同步 DSN（注意 URL 编码）" ;;
    esac
  }
  check_dsn RDBMS__URL MYSQL_PASSWORD
  check_dsn MONGO__URI MONGO_PASSWORD
  check_dsn REDIS__URL REDIS_PASSWORD

  GW="$(env_get AI_GATEWAY__BASE_URL)"
  if [ -z "$GW" ]; then
    fail "AI_GATEWAY__BASE_URL 未设置或为空：会回落默认 http://higress:8080/v1（本集群未部署 Higress）"
  else
    INCLUSTER=0
    case "$GW" in
      http://higress:*|http://higress/*) ok "AI_GATEWAY__BASE_URL 指向集群内 Higress（部署并在控制台配置 provider/路由/consumer 后，在集群内做真实 AI 验收）"; INCLUSTER=1 ;;
      https://*) ok "AI_GATEWAY__BASE_URL 使用 HTTPS" ;;
      http://*) warn "AI_GATEWAY__BASE_URL 为明文 HTTP：消费者 key/AI 内容会明文过网；生产必须 HTTPS 或 VPN/隧道" ;;
      *) warn "AI_GATEWAY__BASE_URL 不以 http(s):// 开头：$GW" ;;
    esac
    if [ "$SKIP_GATEWAY" -eq 1 ]; then
      warn "--skip-gateway：跳过网关可达性探测（Gate 3 验收前必须从 VM 内补测）"
    elif [ "$INCLUSTER" -eq 1 ]; then
      warn "集群内 Higress：跳过外部探测；请先启用 deploy/k8s/30-apps/higress.yaml，port-forward 控制台完成配置，再做真实 AI 调用验收（playbook §8.1）"
    else
      BASE="${GW%/v1}"
      PROBE="$BASE/models"
      CODE=""; WHERE=""
      if [ "$CLUSTER_OK" -eq 1 ] && ssh -o BatchMode=yes -o ConnectTimeout=4 "$DATABASE_NODE" true >/dev/null 2>&1; then
        Q="$(printf '%q' "$PROBE")"
        CODE="$(ssh -o BatchMode=yes -o ConnectTimeout=4 "$DATABASE_NODE" "curl -sS -m 8 -o /dev/null -w '%{http_code}' $Q" 2>/dev/null || true)"
        WHERE="VM $DATABASE_NODE"
      elif command -v curl >/dev/null 2>&1; then
        CODE="$(curl -sS -m 8 -o /dev/null -w '%{http_code}' "$PROBE" 2>/dev/null || true)"
        WHERE="WSL 本机"
      fi
      case "$CODE" in
        2??|3??|400|401|403|404|405) ok "AI 网关可达（$WHERE，/models 返回 $CODE；无鉴权 401/403 也说明网络可达）" ;;
        "") fail "无法探测 AI 网关（无 curl 或连接超时）：先确认 $GW 从集群 VM 可达，或在集群内启用 Higress" ;;
        *) fail "AI 网关不可达/异常（$WHERE，/models 返回 $CODE）：先修复外部网关或改用集群内 Higress（playbook §8.1）" ;;
      esac
    fi
  fi

  SHARE="$(env_get SHARE_DOMAIN)"
  case "$SHARE" in
    "") warn "SHARE_DOMAIN 未设置：分享链接会回退公网 IP/当前来源；lab 建议设为实际访问入口（如 mindbase:8443）" ;;
    *minbase.top*) warn "SHARE_DOMAIN=$SHARE 疑似生产域名：lab 应使用独立域名/端口，避免分享/邮件/回调指向生产" ;;
    *) ok "SHARE_DOMAIN 已设置：$SHARE" ;;
  esac

  EMAIL_KEY="$(env_get EMAIL__API_KEY)"
  EMAIL_FROM="$(env_get EMAIL__FROM_EMAIL)"
  EMAIL_FRONT="$(env_get EMAIL__FRONTEND_URL)"
  GID="$(env_get GOOGLE__CLIENT_ID)"
  GSEC="$(env_get GOOGLE__CLIENT_SECRET)"
  if [ -z "$EMAIL_KEY" ] && [ -z "$GID$GSEC" ]; then
    warn "既没有 EMAIL__API_KEY 也没有 Google OAuth：全新实例没有可登录用户（无内置账号），Gate 4 无法完成"
  fi
  if [ -n "$EMAIL_KEY" ]; then
    if [ -z "$EMAIL_FRONT" ]; then
      warn "EMAIL__FRONTEND_URL 未设置：密码重置链接会落到镜像默认 http://localhost:3000；设为 lab 入口（如 https://mindbase:8443）"
    else
      ok "EMAIL__FRONTEND_URL 已设置"
    fi
    case "$EMAIL_FROM" in
      ""|*onboarding@resend.dev*) warn "EMAIL__FROM_EMAIL 为 Resend 测试发件人或未设置：仅能发到 Resend 账号邮箱；生产需已验证域名发件人" ;;
      *) ok "EMAIL__FROM_EMAIL 已使用自定义发件人" ;;
    esac
  fi
  if [ -n "$GID$GSEC" ] && [ -z "$(env_get GOOGLE__REDIRECT_URI)" ]; then
    warn "提供了 Google 凭据但 GOOGLE__REDIRECT_URI/GOOGLE__ENABLED 未设置（可选登录方式未启用）"
  fi

  AID="$(env_get ALIPAY_APP_ID)"
  APRIV="$(env_get ALIPAY_APP_PRIVATE_KEY)"
  AGW="$(env_get ALIPAY_GATEWAY_URL)"
  if [ -n "$AID" ] || [ -n "$APRIV" ]; then
    case "$AGW" in
      *alipaydev*|*sandbox*) warn "检测到支付宝沙箱凭据（确认 ALIPAY_GATEWAY_URL 为沙箱且不会产生真实资金）" ;;
      *) fail "检测到支付宝凭据但网关非沙箱（${AGW:-默认生产网关}）：lab 必须移除 ALIPAY_* 键，或显式配置沙箱网关；否则可能产生真实订单/回调" ;;
    esac
  else
    ok "未配置支付宝凭据（lab 不启用真实支付）"
  fi

  OPT_MISS=""
  for k in MINIO_EVENT_TOKEN APP_CLOUD_ADMIN_REVIEW_TOKEN MCP_KEY_VERIFY_KEY; do
    [ -n "$(env_get "$k")" ] || OPT_MISS="$OPT_MISS $k"
  done
  if [ -n "$OPT_MISS" ]; then
    warn "可选安全令牌为空：$OPT_MISS（分别影响 MinIO 事件结算、管理台受控预览、动态 MCP Key；按需设置随机值）"
  else
    ok "MinIO 事件/管理台预览/动态 MCP 校验令牌均已设置"
  fi
fi

# ---------------------------------------------------------------------------
section "3. 本地证书与主密钥文件"
# ---------------------------------------------------------------------------
CERT_FILES="secrets/certs/openresty/fullchain.pem secrets/certs/openresty/privkey.pem secrets/certs/openresty/dev-ca.crt secrets/certs/apisix/server.crt secrets/certs/apisix/server.key secrets/certs/apisix/dev-ca.crt secrets/certs/app-content/dev-ca.crt secrets/certs/app-content/server.crt secrets/certs/app-content/server.key app-pay/certs/pay.crt app-pay/certs/pay.key app-pay/certs/ca.crt app-pay/certs/truststore.p12 secrets/certs/postgres/server.crt secrets/certs/postgres/server.key secrets/certs/postgres/dev-ca.crt"
MISS_CERT=""
for f in $CERT_FILES; do
  [ -s "$f" ] || MISS_CERT="$MISS_CERT $f"
done
if [ -z "$MISS_CERT" ]; then
  ok "bootstrap 所需 16 个证书文件齐全"
else
  fail "缺少证书文件：$MISS_CERT （lab 工作区可从现有 dev 证书复制，或在有 Docker 的环境按 gen-certs 生成；不要在已有数据的环境盲目自动重签）"
fi

if [ -s secrets/api_key_encryption_key ]; then
  ok "主密钥 secrets/api_key_encryption_key 已存在（请离线加密备份；更换后历史密文不可解）"
else
  fail "缺少 secrets/api_key_encryption_key：先在独立 lab 工作区显式生成并备份，不要依赖 bootstrap 在已有数据时自动生成"
fi

if command -v openssl >/dev/null 2>&1 && [ -s secrets/certs/openresty/fullchain.pem ]; then
  if openssl x509 -in secrets/certs/openresty/fullchain.pem -noout -checkend 2592000 >/dev/null 2>&1; then
    ok "OpenResty 入口证书 30 天内不过期"
  else
    warn "OpenResty 入口证书已过期或 30 天内过期：替换 openresty-tls 并滚动重启"
  fi
  if openssl x509 -in secrets/certs/openresty/fullchain.pem -noout -ext subjectAltName 2>/dev/null | grep -q 'DNS:mindbase'; then
    ok "入口证书 SAN 含 DNS:mindbase（与 lab 入口 https://mindbase:8443 匹配）"
  else
    warn "入口证书 SAN 不含 DNS:mindbase：若用 https://mindbase:8443 访问需重新签发证书（或改用证书已覆盖的主机名）"
  fi
fi

# ---------------------------------------------------------------------------
section "汇总"
printf 'PASS=%d  WARN=%d  FAIL=%d\n' "$PASS" "$WARN" "$FAIL"
if [ "$FAIL" -gt 0 ]; then
  printf '结论：预检未通过。先清零全部 FAIL，再按 docs/kubernetes/06-wsl-lab-enterprise-playbook.md Gate 2 部署。\n'
  exit 1
fi
printf '结论：预检通过（WARN 项需记录/接受）。下一步（先不 apply）：\n'
printf '  bash deploy/k8s/bootstrap.sh --env-file %s --refresh-env-k8s --database-node %s --skip-apply\n' "$ENV_FILE" "$DATABASE_NODE"
exit 0
