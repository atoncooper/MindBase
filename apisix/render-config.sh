#!/bin/sh
# 将 APISIX standalone 运行时配置（conf/apisix.yaml）由模板渲染生成。
#
# APISIX 的 yaml 配置提供程序无法读取环境变量，因此密钥须在 APISIX 启动前完成替换。
# 本脚本由容器入口脚本调用，输出至 /usr/local/apisix/conf/apisix.yaml（APISIX 轮询并热加载
# 该文件）。渲染产物仅保存在容器内（已 gitignore）；仓库中的模板保留占位符。
#
# 输出约定：渲染结果必须以字面量 #END 行结尾，否则 yaml provider 拒绝加载。模板末尾已包含；
# 若手工编辑导致缺失，本脚本末尾会补全。
#
# 必需环境变量：
#   APISIX_CONSUMER_KEY   共享内部 consumer key（同时用于 X-Internal-Key / X-API-Key 注入）
# 可选环境变量（未设置时每次渲染随机生成）：
#   PAY_READONLY_KEY      pay_readonly consumer（会员查询）
#   PAY_OPS_KEY           pay_ops consumer（开通/退款）；供 app-admin 使用
#
# 可选拓扑：compose（默认）| k8s。K8s 清单中 app-ts / app-user / app-cloud / app-content-mcp 监听明文 HTTP，
# 而模板按 Compose 的 HTTPS 内网编写；设为 k8s 时渲染阶段将它们（仅这些）的上游 scheme、
# 主动健康检查类型与 forward-auth 地址改写为 HTTP，其余上游（app-content/app-pay https、
# app-sandbox http）保持不变。
#   APISIX_TOPOLOGY       compose（默认）| k8s
#
# 可选分域内部 key（按服务分权）；未设置时回落到 APISIX_CONSUMER_KEY，以兼容旧 .env
# （重复 key 时向 stderr 输出 WARNING，渲染继续）：
#   APISIX_MCP_KEY        internal_mcp（app-content-mcp -> note/board/quiz）
#   APISIX_SANDBOX_KEY    internal_sandbox（app-ts -> app-sandbox 控制面）
#
# 用法：render-config.sh <template> <output>
set -eu

tpl=${1:-}
out=${2:-}
if [ -z "$tpl" ] || [ -z "$out" ]; then
  echo "usage: render-config.sh <template> <output>" >&2
  exit 2
fi
if [ ! -f "$tpl" ]; then
  echo "[apisix-config] template not found: $tpl" >&2
  exit 1
fi
if [ -z "${APISIX_CONSUMER_KEY:-}" ]; then
  echo "[apisix-config] APISIX_CONSUMER_KEY is required" >&2
  exit 1
fi

random_key() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -base64 36 | tr -d '\n=+/' | cut -c1-48
  elif command -v base64 >/dev/null 2>&1; then
    head -c 36 /dev/urandom | base64 | tr -d '\n=+/' | cut -c1-48
  else
    od -An -N36 -tx1 /dev/urandom | tr -d ' \n' | cut -c1-48
  fi
}

escape_sed() {
  printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/&/\\&/g' -e 's/|/\\|/g'
}

pay_readonly=${PAY_READONLY_KEY:-$(random_key)}
pay_ops=${PAY_OPS_KEY:-$(random_key)}
# app-pay 服务端二次校验 key（X-Internal-Key）：未单独配置时回落到共享内部 key，
# 与 app-pay 的 ${PAY_INTERNAL_KEY:${APISIX_CONSUMER_KEY:}} 默认值保持一致。
pay_internal=${PAY_INTERNAL_KEY:-${APISIX_CONSUMER_KEY:-}}

# 分域内部 key：已配置时使用独立值，否则使用共享 key。
mcp_key=${APISIX_MCP_KEY:-$APISIX_CONSUMER_KEY}
sandbox_key=${APISIX_SANDBOX_KEY:-$APISIX_CONSUMER_KEY}

# 重复 consumer key 告警（不输出密钥内容）。APISIX standalone 以 key 为索引保存 key-auth
# consumer：多个 consumer 共用同一 key 时仅一个生效（后加载者覆盖先加载者），因此
# consumer-restriction 白名单未包含实际生效 consumer 的路由将返回 403。为保证旧 .env 兼容，
# 渲染继续执行；修复方式为设置互不相同的 key。
if [ "$mcp_key" = "$APISIX_CONSUMER_KEY" ]; then
  if [ -z "${APISIX_MCP_KEY:-}" ]; then
    echo "[apisix-config] WARNING: APISIX_MCP_KEY is unset; internal_mcp falls back to APISIX_CONSUMER_KEY (same key as consumer internal). Duplicate key-auth keys are collapsed by APISIX standalone (the later consumer wins), which can cause 403 on MCP/note/board/quiz and membership routes. Fix: set a distinct APISIX_MCP_KEY (scripts/init-env.sh generates one; add the key to old .env), rebuild the Secret/ConfigMap and restart APISIX." >&2
  else
    echo "[apisix-config] WARNING: APISIX_MCP_KEY equals APISIX_CONSUMER_KEY; consumer internal_mcp collides with internal. APISIX standalone keeps only one consumer per duplicate key (the later consumer wins), which can cause 403 on MCP/note/board/quiz and membership routes. Fix: set a distinct APISIX_MCP_KEY, rebuild the Secret/ConfigMap and restart APISIX." >&2
  fi
fi
if [ "$sandbox_key" = "$APISIX_CONSUMER_KEY" ]; then
  if [ -z "${APISIX_SANDBOX_KEY:-}" ]; then
    echo "[apisix-config] WARNING: APISIX_SANDBOX_KEY is unset; internal_sandbox falls back to APISIX_CONSUMER_KEY (same key as consumer internal). Duplicate key-auth keys are collapsed by APISIX standalone (the later consumer wins), which can cause 403 on MCP/note/board/quiz and membership routes. Fix: set a distinct APISIX_SANDBOX_KEY (scripts/init-env.sh generates one; add the key to old .env), rebuild the Secret/ConfigMap and restart APISIX." >&2
  else
    echo "[apisix-config] WARNING: APISIX_SANDBOX_KEY equals APISIX_CONSUMER_KEY; consumer internal_sandbox collides with internal. APISIX standalone keeps only one consumer per duplicate key (the later consumer wins), which can cause 403 on MCP/note/board/quiz and membership routes. Fix: set a distinct APISIX_SANDBOX_KEY, rebuild the Secret/ConfigMap and restart APISIX." >&2
  fi
fi
if [ "$mcp_key" = "$sandbox_key" ]; then
  echo "[apisix-config] WARNING: APISIX_MCP_KEY and APISIX_SANDBOX_KEY resolve to the same value; consumers internal_mcp and internal_sandbox share one key. APISIX standalone keeps only one consumer per duplicate key (the later consumer wins), which can cause 403 on MCP/note/board/quiz and membership/internal routes. Fix: set distinct APISIX_MCP_KEY and APISIX_SANDBOX_KEY, rebuild the Secret/ConfigMap and restart APISIX." >&2
fi

sed \
  -e "s|__APISIX_CONSUMER_KEY__|$(escape_sed "$APISIX_CONSUMER_KEY")|g" \
  -e "s|__APISIX_MCP_KEY__|$(escape_sed "$mcp_key")|g" \
  -e "s|__APISIX_SANDBOX_KEY__|$(escape_sed "$sandbox_key")|g" \
  -e "s|__PAY_INTERNAL_KEY__|$(escape_sed "$pay_internal")|g" \
  -e "s|__PAY_READONLY_KEY__|$(escape_sed "$pay_readonly")|g" \
  -e "s|__PAY_OPS_KEY__|$(escape_sed "$pay_ops")|g" \
  "$tpl" > "$out"

# 将 CRLF 统一为 LF：Windows 检出可能产生 CRLF 模板，下方 awk/sed 块标记使用行尾锚点（$），
# 若尾部存在 \r 将无法匹配（残留 __APISIX_TLS_*__ 占位符并导致渲染中止）。
# 生成的配置用于 Linux 侧 APISIX，统一使用 LF。
tr -d '\r' < "$out" > "$out.lf" && mv "$out.lf" "$out"

# ---- 部署拓扑适配（compose / k8s）----
# 模板以 Compose 内网为默认拓扑。K8s 清单只对少数服务改为明文 HTTP（app-ts / app-user /
# app-cloud / app-sandbox），其余仍为 HTTPS（app-content / app-pay）。这里仅对 K8s 拓扑
# 做定向改写，避免维护两份巨大的模板；是否匹配由上游 id 与固定缩进决定，测试见
# apisix/ 下渲染检查或 docs/kubernetes/01-prerequisites.md §4 协议矩阵。
topology=${APISIX_TOPOLOGY:-compose}
case "$topology" in
  compose) ;;
  k8s)
    awk '
      /^  - id: / {
        id = $3
        k8s_http = (id == "upstream-app-user-auth" || id == "upstream-app-user-settings" || id == "upstream-app-cloud" || id == "upstream-app-ts" || id == "upstream-app-content-mcp")
      }
      k8s_http && /^    scheme: https$/ { sub(/https$/, "http") }
      k8s_http && /^        type: https$/ { sub(/https$/, "http") }
      { print }
    ' "$out" > "$out.k8s" && mv "$out.k8s" "$out"
    sed -e 's|https://app-user:8006|http://app-user:8006|g' "$out" > "$out.k8s" && mv "$out.k8s" "$out"
    ;;
  *)
    echo "[apisix-config] unknown APISIX_TOPOLOGY=$topology (expected compose|k8s)" >&2
    exit 2
    ;;
esac

# ---- 内部 TLS 终止证书（9443 监听）----
# APISIX yaml provider 要求在 SSL 资源中内联 PEM 内容（仅配置 apisix.ssl.cert/key 只是
# 无 SNI 的后备）。将 cert-gen 签发的叶子证书渲染到声明式 ssls 块；未挂载证书时移除该块，
# 使 APISIX 仍可以仅 HTTP 启动。
tls_cert_file=${APISIX_TLS_CERT_FILE:-/usr/local/apisix/conf/certs/apisix/server.crt}
tls_key_file=${APISIX_TLS_KEY_FILE:-/usr/local/apisix/conf/certs/apisix/server.key}
if grep -q '__APISIX_TLS_CERT_PEM__' "$out"; then
  if [ -s "$tls_cert_file" ] && [ -s "$tls_key_file" ]; then
    awk -v certfile="$tls_cert_file" -v keyfile="$tls_key_file" '
      /__APISIX_TLS_CERT_PEM__/ {
        while ((getline line < certfile) > 0) print "      " line
        close(certfile); next
      }
      /__APISIX_TLS_KEY_PEM__/ {
        while ((getline line < keyfile) > 0) print "      " line
        close(keyfile); next
      }
      { print }
    ' "$out" > "$out.tls.tmp" && mv "$out.tls.tmp" "$out"
  else
    awk '/^# BEGIN-INTERNAL-TLS$/ {skip=1; next} /^# END-INTERNAL-TLS$/ {skip=0; next} !skip {print}'       "$out" > "$out.tls.tmp" && mv "$out.tls.tmp" "$out"
    echo "[apisix-config] WARNING: internal TLS cert missing ($tls_cert_file); 9443 SNI cert disabled" >&2
  fi
fi

if grep -q '__APISIX_CONSUMER_KEY__\|__APISIX_MCP_KEY__\|__APISIX_SANDBOX_KEY__\|__PAY_READONLY_KEY__\|__PAY_OPS_KEY__\|__PAY_INTERNAL_KEY__\|__APISIX_TLS_' "$out"; then
  echo "[apisix-config] placeholder left after render; check template" >&2
  exit 1
fi

# yaml 配置提供程序仅在 conf/apisix.yaml 以 #END 结尾时加载。模板已包含该行；此处补充
# 后备逻辑，避免手工编辑模板后整个网关配置被静默禁用。
if [ "$(tail -n 1 "$out" | tr -d '[:space:]')" != "#END" ]; then
  printf '\n#END\n' >> "$out"
  echo "[apisix-config] appended missing #END marker to $out" >&2
fi
chmod 640 "$out" 2>/dev/null || true
echo "[apisix-config] rendered $out from $tpl"
