#!/bin/sh
# MindBase APISIX entrypoint — standalone yaml 模式（无 etcd / 无 Admin API）。
#
# 1. render the declarative runtime config from the template + env into
#    /usr/local/apisix/conf/apisix.yaml (APISIX's yaml provider polls this file
#    every second and hot-reloads on change);
# 2. build the CA trust bundle (system CAs + app-content board CA);
# 3. hand over to the stock APISIX entrypoint. APISIX_STAND_ALONE=true is
#    exported below so the stock entrypoint only runs `apisix init` (nginx.conf
#    generation + standalone config validation) and starts OpenResty in the
#    foreground — it must NOT run `apisix init_etcd` (no etcd in this deployment).
set -eu

: "${APISIX_CONSUMER_KEY:?APISIX_CONSUMER_KEY is required (internal M2M API key)}"
export APISIX_CONSUMER_KEY

# The stock apisix-docker entrypoint branches on APISIX_STAND_ALONE. Keep it true
# even if a stack forgets to set it: this image is standalone-only.
export APISIX_STAND_ALONE="${APISIX_STAND_ALONE:-true}"

# Fixed container paths: every stack mounts config.yaml / apisix.yaml.template /
# render-config.sh at these locations (k8s uses subPath mounts). The rendered
# runtime config must live under conf/ — that is where the yaml provider reads it.
CONF_DIR=/usr/local/apisix/conf
RUNTIME_CONFIG="$CONF_DIR/apisix.yaml"
TEMPLATE="$CONF_DIR/apisix.yaml.template"
RENDER_SCRIPT="$CONF_DIR/render-config.sh"
CA_BUNDLE=/tmp/ca-bundle.crt

sh "$RENDER_SCRIPT" "$TEMPLATE" "$RUNTIME_CONFIG"

# The host may inject HTTP_PROXY into every container; APISIX's cosocket clients
# must not use it for internal service names.
unset HTTP_PROXY http_proxy HTTPS_PROXY https_proxy

cat /etc/ssl/certs/ca-certificates.crt > "$CA_BUNDLE"
# app-content board CA = trust anchor for the HTTPS upstream. Stacks that do not
# mount it simply skip the append.
if [ -s "$CONF_DIR/certs/board/dev-ca.crt" ]; then
  cat "$CONF_DIR/certs/board/dev-ca.crt" >> "$CA_BUNDLE"
fi

exec /docker-entrypoint.sh docker-start
