#!/bin/sh
# MindBase APISIX 入口脚本 — standalone yaml 模式（无 etcd、无 Admin API）。
#
# 1. 由模板与环境变量渲染声明式运行时配置至 /usr/local/apisix/conf/apisix.yaml
#    （APISIX 的 yaml provider 每秒轮询该文件并在变更后热加载）；
# 2. 构建 CA 信任包（系统 CA 与 app-content board CA）；
# 3. 转交 stock APISIX 入口脚本。下方导出 APISIX_STAND_ALONE=true，使 stock 入口仅执行
#    apisix init（生成 nginx.conf 并校验 standalone 配置），随后在前台启动 OpenResty；
#    不执行 apisix init_etcd（本部署不使用 etcd）。
set -eu

: "${APISIX_CONSUMER_KEY:?APISIX_CONSUMER_KEY is required (internal M2M API key)}"
export APISIX_CONSUMER_KEY

# stock apisix-docker 入口依据 APISIX_STAND_ALONE 分支。即使部署未显式设置，也保持为 true：
# 本镜像仅支持 standalone 模式。
export APISIX_STAND_ALONE="${APISIX_STAND_ALONE:-true}"

# 固定容器路径：各部署栈均将 config.yaml、apisix.yaml.template、render-config.sh 挂载至
# 以下位置（K8s 使用 subPath 挂载）。运行时配置必须位于 conf/ 下，yaml provider 从该目录读取。
CONF_DIR=/usr/local/apisix/conf
RUNTIME_CONFIG="$CONF_DIR/apisix.yaml"
TEMPLATE="$CONF_DIR/apisix.yaml.template"
RENDER_SCRIPT="$CONF_DIR/render-config.sh"
CA_BUNDLE=/tmp/ca-bundle.crt

sh "$RENDER_SCRIPT" "$TEMPLATE" "$RUNTIME_CONFIG"

# 宿主可能向容器注入 HTTP_PROXY；APISIX 的 cosocket 客户端不得对内部服务名使用该代理。
unset HTTP_PROXY http_proxy HTTPS_PROXY https_proxy

cat /etc/ssl/certs/ca-certificates.crt > "$CA_BUNDLE"
# 将 app-content board CA 追加至 APISIX cosocket CA 包。注意：apisix.yaml.template 中的
# 上游 TLS 证书校验当前关闭（未配置 upstream tls.verify/ca_certs），此 CA 包仅在启用校验后
# 才作为信任锚生效。未挂载该 CA 的部署栈跳过追加。
if [ -s "$CONF_DIR/certs/board/dev-ca.crt" ]; then
  cat "$CONF_DIR/certs/board/dev-ca.crt" >> "$CA_BUNDLE"
fi

exec /docker-entrypoint.sh docker-start
