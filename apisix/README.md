# APISIX 配置维护（standalone yaml，无 etcd / 无 Admin API / 无 Dashboard）

APISIX 3.20 以 **standalone（`deployment.role: data_plane` + `role_data_plane.config_provider: yaml`）**
模式运行：路由、上游、消费者、SSL、插件配置全部来自**渲染后的本地文件**
`/usr/local/apisix/conf/apisix.yaml`。没有 etcd，没有 Admin API（9180），没有内嵌 Dashboard。

## 文件

- `config.yaml`：进程配置（data_plane + yaml provider、9443 监听、control API、prometheus、SSE 等）。
- `config.k8s.yaml`：k8s 变体（etcd 删除后内容与 config.yaml 一致，仅头注释不同；k8s 用
  ConfigMap `apisix-config` 从它创建 config.yaml）。
- `apisix.yaml.template`：**运行时配置模板，也是唯一配置来源**。容器启动时 `render-config.sh`
  把 `__APISIX_*` / `__PAY_*` 占位符替换为 env 后渲染到 `conf/apisix.yaml`；文件必须以
  `#END` 结尾（模板末尾已带，渲染脚本还会兜底补一行），APISIX 每秒轮询该文件，变化即热加载。
- `render-config.sh`：渲染脚本（占位符替换 + 内部 9443 证书 PEM 注入 + `#END` 兜底）；
  渲染产物只在容器内，不提交。
- `Dockerfile` / `entrypoint.sh`：派生镜像 `atoncooper/mind-base-apisix`（stock APISIX 3.20 +
  启动时渲染运行时配置的 entrypoint；已无 Go 同步程序 / 无 `apisix/sync/`）。

> **改路由 / 上游 / 消费者 / 插件 / 证书 = 改 `apisix.yaml.template`，然后重建镜像（compose
> `--build`）或重建 k8s ConfigMap，并重启 APISIX 容器。** 在容器里直接改运行中的
> `conf/apisix.yaml` 只对本次容器有效，容器重启即丢（仅用于线上排障）。

## 启动与配置

- 必填 env：`APISIX_CONSUMER_KEY`（内部 M2M key）。
- 可选密钥拆分（未设置时按模板注释回落到共享 key）：`APISIX_MCP_KEY` / `APISIX_SANDBOX_KEY` /
  `PAY_READONLY_KEY` / `PAY_OPS_KEY` / `PAY_INTERNAL_KEY`。
- `APISIX_STAND_ALONE=true`：派生镜像 entrypoint 会兜底设置。stock `apisix-docker` 入口靠它
  跳过 `apisix init_etcd`（data_plane 部署没有 etcd），并校验 role/config_provider 一致。
- 启动日志：`docker compose logs apisix | grep apisix-config` 应出现
  `[apisix-config] rendered /usr/local/apisix/conf/apisix.yaml from ...`。
- 健康检查：容器内 **9080** 监听（`/proc/net/tcp` 端口 hex `:2378`）。Admin/Dashboard 已删除，
  不再有 9180 / 19180 端口。

### 关于 Admin API / Dashboard（已移除）

- standalone 模式下 Admin API 不可用，Dashboard 也不启用；本项目不再发布 9180/19180，
  `.env` 里不再需要 `APISIX_ADMIN_KEY`。
- 需要确认"当前到底在跑什么配置"：直接读渲染产物，例如
  `docker compose exec apisix head -n 40 /usr/local/apisix/conf/apisix.yaml`，或整份导出
  `docker compose exec apisix cat /usr/local/apisix/conf/apisix.yaml > /tmp/apisix.yaml`
  （最后一行应为 `#END`）。

## 备份 / 回滚

- **配置备份 = git**：`apisix/**`（模板 + 进程配置 + 渲染脚本）在仓库中，tag/commit 即历史版本。
- **密钥备份 = `.env`**：`APISIX_CONSUMER_KEY` / `APISIX_MCP_KEY` / `APISIX_SANDBOX_KEY` /
  `PAY_READONLY_KEY` / `PAY_OPS_KEY` 等；丢失需全栈同步轮换。
- **证书备份 = `secrets/certs/`**（gitignored）：`scripts/gen-certs.sh` 重新生成，或从备份恢复。
- **回滚**：`git checkout <旧 tag> -- apisix/` 后 `docker compose up -d --build apisix`（compose 栈）；
  k8s 重建 ConfigMap + 滚动重启。没有 etcd 数据需要回滚。

## 从旧 etcd 模式迁移（1.0.29 及以前）的漂移导出

旧版运行时真值是 etcd（Dashboard/Admin API 写入），迁移前应导出并 diff，把线上生效但模板里
没有的改动回填到 `apisix.yaml.template`：

```bash
# ① 旧 etcd 模式导出（compose 栈；etcd mTLS 证书路径见当时的 compose 挂载）
docker compose exec etcd etcdctl \
  --endpoints=https://127.0.0.1:2379 \
  --cacert=/certs/dev-ca.crt --cert=/certs/server.crt --key=/certs/server.key \
  get --prefix /apisix --keys-only

# ② 或经旧 Admin API 逐资源导出（X-API-KEY = 旧 .env 的 APISIX_ADMIN_KEY）
for r in routes upstreams consumers ssls plugin_configs global_rules; do
  curl -sk -H "X-API-KEY: $APISIX_ADMIN_KEY" \
    "https://127.0.0.1:19180/apisix/admin/$r?page=1&page_size=500" > "/tmp/etcd-$r.json"
done

# ③ 与迁移后的渲染产物 diff（JSON -> YAML 后对比 route id / plugins / upstream_id 等）
docker compose exec apisix cat /usr/local/apisix/conf/apisix.yaml > /tmp/standalone.yaml
```

迁移检查清单：route id / upstream id / plugin_config id 唯一且引用存在；`/internal/*` 有
key-auth + consumer-restriction；用户路由有 forward-auth；没有 catch_all。

## 网关策略矩阵（每条路由都走完整策略，不是"裸转发"）

| 能力 | 实现位置 | 说明 |
|---|---|---|
| 认证（用户） | 路由 `forward-auth` | 调 app-user `/internal/auth/verify`，注入 `X-Uid`/`X-Roles`；先 remove 客户端伪造值 |
| 认证（服务） | `key-auth` + `consumer-restriction` | 5 个 consumer：`internal` / `internal_mcp` / `internal_sandbox` / `pay_readonly` / `pay_ops`；内部路由按域只允许对应 consumer，防只读 key 越权调用 |
| 凭据隔离 | `key-auth.hide_credentials` | apikey 不进入上游；需要上游二次校验的（app-content/app-pay/app-sandbox）由 `proxy-rewrite` 注入 `X-API-Key`/`X-Internal-Key` |
| consumer 配额 | `consumers[].plugins.limit-count` | internal 12000/min、pay_readonly 3000/min、pay_ops 600/min；超限 429 |
| 路由限流 | `limit-req` | 按真实客户端 IP（见 real-ip）；内部内容接口 20rps/burst10，sandbox 30rps，支付回调 50rps |
| 并发保护 | `limit-conn` | SSE/LLM/沙箱/脚本上传按 IP 限并发，超限 503（不排队打爆后端） |
| 真实客户端 IP | 全局规则 `real-ip` | 边缘 nginx 覆盖 `X-Forwarded-For`，还原真实 IP；否则所有按 IP 限流会退化成"全站共享一个桶" |
| 超时 | 路由 `timeout` + upstream `timeout` | SSE（task-quiz/chat）read 3600s；LLM 生成 300s；脚本上传 send 60s/read 120s；普通 30s |
| 重试 | upstream `retries` | 普通 API 2 次；SSE 0 次（重放半条流会污染输出） |
| 健康检查 | upstream `checks`（active+passive） | 5s 探 `/health`，失败节点摘除，快速 503 而非挂死 |
| 连接复用 | upstream `keepalive_pool` | size 10 / idle 60s / requests 100，降低后端握手开销 |
| 请求追踪 | `request-id`（全路由） | 生成并回写 `X-Request-Id`，贯穿 nginx/APISIX/Go 服务日志 |
| 安全响应头 | 全局规则 `response-rewrite` | `X-Content-Type-Options` / `X-Frame-Options` / `Referrer-Policy` / `Permissions-Policy`（header_filter，不影响 SSE） |
| 指标 | 全局规则 `prometheus` | 导出 `apisix:9091/metrics`（容器网络内，不发布到宿主），配 `plugin_attr.prometheus` |
| 复用策略 | `plugin_configs` | `pc_internal_keyauth`：内部 key-auth 路由共享同一套认证+限流+凭据策略，改一处全生效（特殊路由的差异策略内联） |
| 路由分组 | 路由 `labels.domain` | `user` / `internal` / `pay` / `public`，用于审计与筛选（labels 在模板里 grep 即得） |
| 匹配优先级 | 路由 `priority` | 更具体路径优先（如 `/tasks/register` 100 > `/tasks/*` 50），避免被通配符吞掉 |
| TLS | `config.yaml` `ssl_protocols` | 9443 监听 TLS 下限 1.2（1.3 启用），`server_tokens off` 隐藏版本号 |

### 为什么不是每条路由都手写一遍

- 相同策略用 `plugin_configs` 收敛：改限流/认证只改一处，不会出现"某条 API 忘了加鉴权"。
- 不同策略内联：有的路由需要 `proxy-rewrite` 改路径（sandbox）、有的要 `limit-req` 不同阈值（支付回调）、有的不能有 forward-auth（board preflight）——差异显式写在路由里，评审时一眼可见。

### 尚未启用的高级能力（按需改模板启用，别在运行中手改）

- `api-breaker`：对纯 GET 列表接口熔断（当前失败由 upstream 健康检查兜底；对写接口不建议开）。
- `traffic-split`：灰度发布（新建 v2 upstream + 在路由加 `traffic-split` 按权重/Header 分流）。
- `proxy-cache`：APISIX 侧缓存（当前由 OpenResty 边缘缓存承担，避免两份缓存一致性成本）。
- `request-validation`：JSON Schema 入参校验（需与后端契约逐字段对齐后再上）。
- `opentelemetry` / `zipkin`：链路追踪（需要 collector；`plugin_attr` 已预留位置）。
- `http-logger` / `kafka-logger`：访问日志外送（需要日志汇聚端点）。

## 一致性约定（评审/启动冒烟时逐条确认）

- 模板中 route id / upstream id / plugin_config id 唯一，引用均存在；
- 所有路由带 `labels.domain`；`/internal/*` 必须 `key-auth` + `consumer-restriction`；
- 需要上游二次校验 key 的内部路由，必须由 `proxy-rewrite` 注入 `X-API-Key`/`X-Internal-Key`（或显式 `hide_credentials: false` 并注释原因——目前只有 `coding_plan_internal`）；
- 用户路由必须 `forward-auth`（`auth_user`/preflight 等显式公开端点除外），且 remove `X-Uid`/`X-Roles`；
  ⚠️ **不能在 `proxy-rewrite` 里 remove `Authorization`**：该插件在 forward-auth 之前执行，会把 Bearer 提前删掉，forward-auth 读不到凭证 → 不注入 `X-Uid` → 下游（如 app-pay）返回 401；
  身份头只信网关注入值，支付服务本身不解析 Authorization。
- 禁止 `catch_all`；核心路由 `auth_user/cloud_user/workspaces_user/notes_user/pay_user` 齐全；公开端点（`system_ts /health`、`pay_callback`、分享页经宽松 forward-auth）必须有显式注释与限流；
- API 面清单见 [docs/api-inventory.md](../docs/api-inventory.md)，新增接口需同步 APISIX 路由 + edge location + 清单；
- 全局规则必须包含 `real-ip`（否则按 IP 限流失效）、`prometheus`、`response-rewrite`；
- 运行时文件必须以 `#END` 结尾；渲染失败/占位符残留时 entrypoint 直接退出（不要带病启动）。

## 已知边界

- SSE 路由单独声明更长 read timeout。
- 上传字节、HLS、媒体对象由 OpenResty 直连 MinIO，不经过 APISIX。
- 公开分享 `/cloud/s/*` 是 OpenResty 直连 app-cloud 的例外。
- 修改 upstream TLS 校验策略前先确认内部 CA 已挂载；当前上游仍不校验证书。
- standalone 模式下"配置即文件"：多副本各自渲染（k8s 2 副本），不存在共享配置态；同一
  模板 + 同一批密钥保证副本一致。

## 改路由的方式

- **唯一持久化方式：改模板 + 重启**。改 `apisix.yaml.template` → 重建镜像（compose `--build`）
  或重建 k8s ConfigMap `apisix-config` → 重启 APISIX 容器；启动时重新渲染，APISIX 加载新配置。
- **运行中热加载（仅排障）**：替换容器内 `conf/apisix.yaml`（必须以 `#END` 结尾），APISIX 1s 内
  生效；不持久，容器重启即丢——必须回填模板并走正式发布。
