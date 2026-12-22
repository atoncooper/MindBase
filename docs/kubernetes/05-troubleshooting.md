# 排障与已知限制

> 先按 [03-deploy-and-verify.md](03-deploy-and-verify.md) 确认部署顺序和检查项；组件细节见 [components/](components/README.md)。

## 1. 通用定位顺序

```bash
kubectl -n mind-base get pods -o wide
kubectl -n mind-base get pods
kubectl -n mind-base describe pod/"${POD:?请先将 POD 设为目标 Pod 名称}"  | tail -40
kubectl -n mind-base logs deploy/app-ts --tail=100
kubectl -n mind-base logs statefulset/postgres --tail=100
kubectl -n mind-base get events --sort-by=.lastTimestamp | tail -30
kubectl -n mind-base get pvc,svc,endpoints
```

- **Pending**：节点资源不足、nodeSelector/taint 不匹配（数据节点没有 `mindbase.io/database=true` 标签最常见）、PVC 未绑定/StorageClass 不存在；
- **Init 卡住**：所等依赖 Service 未 Ready/端口不通（看 `describe pod` 的 init 日志）；
- **ImagePullBackOff**：镜像名/仓库/离线导入/`imagePullSecrets`；
- **CrashLoopBackOff**：看上一次日志 `kubectl -n mind-base logs <pod> --previous`；常见为 Secret 键缺失、TLS 路径、DB 认证/URL 协议、主密钥文件权限；
- **Running 但 NotReady**：readiness 探针失败（DB/TLS/依赖）；
- **401/403**：`APISIX_CONSUMER_KEY` 不一致、**`APISIX_MCP_KEY`/`APISIX_SANDBOX_KEY` 缺失或与共享 key 重复（consumer 被后者覆盖）**、`X-Uid`/forward-auth、app-pay `PAY_INTERNAL_KEY`、`APP_CLOUD_ADMIN_REVIEW_TOKEN`、`SANDBOX_ADMIN_TOKEN`；
- **502/503**：上游不可达/协议不匹配（HTTP vs HTTPS）、APISIX 路由渲染失败、APISIX→app-content/app-pay 的 HTTPS 握手/协议（**当前上游不校验证书**，不是 x509 校验失败）、app-cloud 配额/依赖。

## 2. 按现象排查

| 现象 | 可能原因与排查 |
|---|---|
| `.env` 改了不生效 | Secret/ConfigMap 未重建或 Pod 未重启；`kubectl get secret mindbase-env -o jsonpath=...`（不要打印敏感值）；重建后 `rollout restart`；镜像内 YAML 改动需重新构建镜像 |
| 服务启动报缺少 `APISIX_CONSUMER_KEY` 或 401 | Secret 键缺失/为空；APISIX 渲染需要该键；确认 `kubectl -n mind-base get secret mindbase-env -o jsonpath="{.data.APISIX_CONSUMER_KEY}"` 非空（不要输出值）；检查 APISIX consumer 与各服务一致 |
| MCP 工具（笔记/quiz/board）、会员查询或其他依赖 `internal` consumer 的路由 403 | **APISIX consumer key 重复**：`APISIX_MCP_KEY`/`APISIX_SANDBOX_KEY` 未独立设置或与 `APISIX_CONSUMER_KEY`/彼此相同。APISIX standalone 以 key 索引 consumer，重复 key 只有一个生效（后定义 consumer 覆盖前者）；路由的 `consumer-restriction` 白名单不含实际生效的 consumer 时返回 403（例如 `internal_mcp` 覆盖 `internal` 后，只认 `internal`/`pay_readonly` 的 `/internal/pay/membership/*` 会员查询 403，只认 `internal` 的其他内部路由也 403；`internal_sandbox` 覆盖后，只认 `internal`/`internal_mcp` 的 MCP 路由 403）。排查：① 确认 Secret 中 `APISIX_CONSUMER_KEY`/`APISIX_MCP_KEY`/`APISIX_SANDBOX_KEY` 三键都存在；② 用 §4 命令只比对三键 sha256（不打印明文）；③ `kubectl -n mind-base logs deploy/apisix | grep -i "WARNING: APISIX_.*KEY"` 看 `render-config.sh` 的重复 key 告警；④ 修复：设置三个互不相同的随机值 → 重建 `mindbase-env`（脚本有改动时同时重建 `apisix-config`）→ 滚动重启 `apisix` 与 `app-content-mcp`/`app-ts`/`app-sandbox`。APISIX standalone 无 Admin API，无法在线查询 consumer；以 Secret 三键哈希 + 渲染日志 + 只读路由探测（如 `GET /internal/pay/membership/1` 应返回 200/404 而非 403）为准 |
| MySQL 认证失败 | `MYSQL_*`/`PAY_MYSQL_*` 与初始化时不一致；Secret 改密未在库内生效；确认 `mindbase-defaults.MYSQL_USER/PAY_MYSQL_USER` 与 DSN 一致；空 PVC 首次启动才会初始化 |
| MongoDB 已就绪，应用连接超时或 TLS 握手失败 | 默认清单 `MONGO_TLS=0`。检查 `MONGO__URI` 是否沿用 Compose 的 `tls=true`，按[环境转换](02-secrets-and-configmaps.md)更新 Secret 并滚动重启使用该连接串的应用 |
| Redis 连接失败/超时 | K8s Redis 明文 6379；`.env` 若为 Compose 的 `rediss://` 会 TLS 失败；改为 `redis://:<REDIS_PASSWORD>@redis:6379/0` 并重建 Secret/重启所有用 Redis 的服务；确认 `REDIS_PASSWORD` 与 Secret 一致 |
| MinIO 上传/预签名失败、AccessDenied | 检查 `MINIO__ACCESS_KEY/SECRET_KEY` 映射（Secret 键名是 `MINIO_ACCESS_KEY/SECRET_KEY`）；`MINIO__SECURE=false` 与 `MINIO__ENDPOINT=http://minio:9000` 是否在 ConfigMap；app-sandbox 桶为 `sandbox-artifacts`，app-cloud 桶为 `drive-videos`；看 MinIO/app-cloud 日志 |
| app-cloud 日志里 MinIO `x509`/`http: server gave HTTP response to HTTPS client` | app-cloud 的 `MINIO__ENDPOINT=http://minio:9000` 与 `MINIO__SECURE=false` 必须同时生效（`mindbase-defaults`）；重启 app-cloud |
| 应用调用 app-ts/app-cloud 超时/TLS 错误 | K8s 内网是 HTTP；检查组件清单中的 HTTP 显式 env（`APPCLOUD__APP_TS__BASE_URL`、`APPCLOUD__QUOTA__MEMBERSHIP_BASE_URL`、`APPAUTH__APP_PAY__BASE_URL`、`APPSETTINGS__APP_CLOUD__BASE_URL`、`APPADMIN__CLOUD_REVIEW__BASE_URL`）；不要只依赖镜像内 HTTPS 默认值 |
| app-cloud 向量化/文档摘要失败 | `APPCLOUD__APP_TS__BASE_URL=http://app-ts:8000` 是否生效；`APPCLOUD__INTERNAL__API_KEY` 来自 APISIX key；app-ts `/internal/rag/*` 可达；看 app-cloud/app-ts 日志 |
| APISIX 起不来/所有 API 404 | `kubectl -n mind-base logs deploy/apisix` 看渲染错误/占位符；`apisix-config` 是否来自 `config.k8s.yaml` + 模板 + render 脚本；`apisix-tls`/`app-board-certs` 是否存在；改模板后重建 ConfigMap 并重启。若 Pod 是 `CreateContainerConfigError`：`mindbase-env` 缺 `APISIX_CONSUMER_KEY`/`APISIX_MCP_KEY`/`APISIX_SANDBOX_KEY` 等必需键（`kubectl describe pod` 会列出缺失 key） |
| OpenResty 502/无法解析上游 | `openresty` initContainer 是否通过（frontend/app-ts/apisix/minio）；nginx.conf 的 resolver 是否替换为集群 DNS；启动脚本是否把 frontend/minio/app-cloud/app-user 上游改写为 K8s 的 HTTP 端口（frontend:3000、minio:9000、app-cloud:8007、app-user:8006）；Service 名/端口；`kubectl -n mind-base logs deploy/openresty` |
| 入口无 EXTERNAL-IP | MetalLB 未装/地址池不在同网段/与节点 IP 冲突；`kubectl get svc nginx -o wide`；云集群用云 LB；查 `kubectl -n metallb-system logs` |
| 入口 502，但 port-forward 正常 | 检查 OpenResty 到上游的 Service/端口、HTTPS/HTTP 协议、`openresty-tls` 与上游证书 |
| 用户注册/登录失败 | 未配 `EMAIL__API_KEY` 且未启用 Google；Resend 域名未验证/发件人被限制；Google 启用与回调在 `app-go/app-user/default.yaml`（需重建镜像）或 env 覆盖；看 app-user 日志 |
| 邮件验证/重置链接指向 `http://localhost:3000` | 在 `mindbase-env` 设置 `EMAIL__FRONTEND_URL=https://<域名>`（app-user 清单已可选映射）并重建 Secret/重启 app-user；或改 `app-go/app-user/default.yaml` 的 `auth.email.frontend_url` 并重建镜像 |
| 管理台登录失败/首登 | `APPADMIN__SEED__PASSWORD` 缺失、为空或弱默认（如 `app-admin`，大小写不敏感）→ app-admin 启动自检失败并拒绝启动（不再回落弱默认）；清单已改为必需 `secretKeyRef`，Secret 缺键时 Pod 可能 `CreateContainerConfigError`；账户已存在时修改 Secret 不会重置密码；`frontend-admin` 未部署（只有 app-admin API）；用 port-forward 8016 |
| 管理台内容预览 503/404 | app-admin 的 `APPADMIN__CLOUD_REVIEW__TOKEN` 与 app-cloud 的 `APPCLOUD__ADMIN_REVIEW__TOKEN` 必须同值且非空（`APP_CLOUD_ADMIN_REVIEW_TOKEN`）；base URL `http://app-cloud:8007`；看 app-admin/app-cloud 日志 |
| 内部支付接口 401（`X-Internal-Key` 不匹配） | APISIX 的 `PAY_INTERNAL_KEY` 与 app-pay 收到的 `PAY_INTERNAL_KEY` 不一致：确保 Secret 中该键同值（APISIX 清单已注入并渲染 X-Internal-Key；为空时两侧都回落到 `APISIX_CONSUMER_KEY`），重建 Secret 后重启 APISIX 与 app-pay |
| 支付页 503/退款复核 404 | `app-pay` 未 Ready（DB/TLS/truststore）；`PAY_OPS_KEY` 为空会导致退款复核组隐藏；`app-pay-mysql` 未就绪；`APPADMIN__PAY_RDBMS__URL` 派生密码错误；Flyway 启动日志 |
| app-pay CrashLoop/SSL 失败 | `app-pay-tls` Secret 是否含 `pay.crt`/`pay.key`/`truststore.p12`；Dockerfile `JAVA_TOOL_OPTIONS` 指向 `/app/certs/truststore.p12`；缺 truststore 会 TLS 客户端失败；确认 Secret 挂载与文件路径 |
| app-content HTTPS 请求失败 | Secret `app-board-certs` 是否含 `server.crt`/`server.key`/`dev-ca.crt`（app-content 自身 HTTPS 加载）；`app-content` 日志 TLS 加载；`curl -k https://.../health`。**注意**：APISIX→app-content 上游 HTTPS 当前仅加密、不校验证书；APISIX 挂载的 `dev-ca.crt` 只是并入 `/tmp/ca-bundle.crt` 的 cosocket trust store，不是上游校验锚；502 先查上游是否监听 8004、SNI/握手与服务健康 |
| app-content-mcp 403/401 | `APISIX_MCP_KEY` 与 `CONTENTMCP__UPSTREAM__API_KEY` 一致；`CONTENT_MCP_SERVICE_KEY` 与 `CONTENTMCP__SERVER__SERVICE_API_KEY`、app-ts `CONTENT_MCP__API_KEY` 一致（入站/出站两组 key 相互独立）；动态 Key（管理台/内部签发与用户个人 Key）校验失败时检查 `MCP_KEY_VERIFY_KEY` 在 app-admin/app-content-mcp 两端一致、app-content-mcp 能访问 `CONTENTMCP__KEYSERVICE__URL`（K8s 为 `http://app-admin:8016`）；若同时出现会员查询 403，先按上文“APISIX consumer key 重复”排查（`internal_mcp` 与 `internal` 同 key 会互相覆盖）；外部宿主使用 `CONTENT_MCP_AUTH_TOKEN` 与 `CONTENTMCP__SERVER__AUTH_TOKEN`；`/internal/mcp-keys/issue` 401/503 检查 `MCP_KEY_ISSUE_KEY` 在 app-admin 与签发调用方一致、且不同于 `MCP_KEY_VERIFY_KEY`；TLS 默认关，确认客户端用 HTTP；若响应头带 `WWW-Authenticate: Bearer resource_metadata=...`，说明 OAuth 已启用，按下一行排查 |
| MCP OAuth 2.1 异常（401/404/503） | ① 404 metadata/PRM：OpenResty/APISIX 是否已加载新配置（`/.well-known/oauth-*`、`/mindbase/api/v1/oauth/`、精确 `/mcp`、`/mcp/keys/verify`）；`/oauth/authorize` 是 frontend 页面，不经 APISIX。② 503（`mcp credential verification unavailable`）：app-content-mcp 调 `http://app-user:8006/oauth/introspect` 失败（网络/超时/非 200）——确认 app-user Ready、Service 8006、`CONTENTMCP__OAUTH__INTROSPECTION_URL` 为 http（K8s/deploy docker）；`MCP_OAUTH_RESOURCE_SERVER_SECRET` 在 app-user 与 app-content-mcp 两端一致（分别查看两者容器 env / Secret 哈希，不打印明文）。③ 401：检查 `CONTENTMCP__OAUTH__ISSUER`/`RESOURCE_URL` 与 app-user 的 issuer/resource 一致、PRM 的 `authorization_servers`/`resource` 是正式 origin、token 未过期且 `scope` 含目标工具；`mbo_at_` 仅在 OAuth 启用（secret 非空）时走内省。④ 同意页报参数错误/回调失败：`redirect_uri` 必须与注册值精确匹配、PKCE 必须 S256、`resource` 等于配置的 MCP resource；查看 app-user 日志与浏览器网络（GET/POST `/mindbase/api/v1/oauth/authorize`，会话 Bearer）。⑤ 外部部署默认 `https://localhost`：K8s 清单已可选映射 5 个 `MCP_OAUTH_*` URL（optional secretKeyRef → `mindbase-env`），但缺失/为空时不注入；对外须在 `.env`/`.env.k8s` 同时设置完整 5 项并重建 Secret/Pod，保证 issuer/resource/PRM 一致（见 [01-prerequisites.md](01-prerequisites.md) §4 提醒） |
| 用户个人 MCP API Key（`/mcp/keys`、`/settings/mcp/api-keys`）503/404/401 | ① 503「MCP 个人访问密钥功能未启用」：app-user 缺 `APPSETTINGS__USER_MCP_KEYS__ADMIN_KEY`（Secret `MCP_KEY_USER_MANAGE_KEY` 未映射/为空）或 `APPSETTINGS__USER_MCP_KEYS__ADMIN_BASE_URL` 为空 → 重建 `mindbase-env` 后滚动重启 app-user；② 503「MCP 个人访问密钥服务认证失败，请检查服务端配置」：app-user 与 app-admin 的 `MCP_KEY_USER_MANAGE_KEY` 不一致（或一侧为空）、app-admin `APPADMIN__MCP__USER_MANAGE_KEY` 未注入；核对两端 Secret/env 哈希（不打印明文）后同时重启两服务；③ 503「暂时不可用」：app-user 调 app-admin 失败/超时/非 JSON/其他 5xx，或协议不符——K8s 应为 `http://app-admin:8016`、`deploy/docker` 为 `http://app-admin-api:8016`、Compose 根栈为 `https://app-admin-api:8016`；检查 app-user 日志 `[MCP_USER_KEYS]`、app-admin 日志、`app-user` 到 `app-admin` Service 可达；app-admin 若配 `security.ip_allowlist` 需包含 app-user 的 Pod/容器网段；④ 404「MCP API key not found」：keyId 不存在、属于其他用户，或为管理台/内部签发的 Key（`owner_uid` 为空，用户面不可见/不可操作）；个人列表只含 `owner_uid=当前 uid` 的 Key（管理台给同一 uid 签发的 external Key 不在其中）；⑤ 用户面 401：forward-auth 未注入有效 `X-Uid`（用户会话/登录问题），不是管理凭据失败——app-user 已把 app-admin 内部 401 映射为 503；⑥ 管理台禁用/撤销后最长约 15s（校验缓存 TTL）才在 `/mcp` 生效。桥接/调试见 [mcp-api-keys.md](../mcp-api-keys.md) |
| app-sandbox 一直 Init / ready 失败 | 未安装 OpenSandbox 或 `opensandbox-server` 未 Ready；`SANDBOX__RUNTIME__OPENSANDBOX__LIFECYCLE_BASE_URL` 与 `opensandbox-api-key`；看 app-sandbox / opensandbox-system 日志；不启用沙箱时改用最小 overlay（`kubectl apply -k deploy/k8s-overlays/minimal`，或 `bootstrap.sh` 默认部署），它不含 app-sandbox 且 app-ts `SANDBOX__ENABLED=false` |
| app-ts 沙箱调用失败/run_code 未执行 | app-ts `SANDBOX__ENABLED=true`、`SANDBOX__BASE_URL=http://apisix:9080/internal/sandbox`；app-ts `SANDBOX__API_KEY`、app-sandbox `SANDBOX__AUTH__API_KEY` 与 APISIX `APISIX_SANDBOX_KEY` 三处同值（清单分别映射到 `APISIX_SANDBOX_KEY`）；APISIX `internal_sandbox` consumer/路由；`SANDBOX__RUNTIME__OPENSANDBOX__POOL_REF=pool-python`；OpenSandbox Pool/节点资源；sandbox smoke Job |
| HLS 视频播放 403 | OpenResty HLS Redis 端口（K8s 6379、DB1 回退 db0）与 `REDIS__URL` 一致；app-cloud 已签发 token cookie；HLS Redis 认证密码；看 OpenResty 日志与 app-cloud HLS 队列 |
| 前端页面正常但 API 指向错误域名 | `NEXT_PUBLIC_API_URL`/`NEXT_PUBLIC_APISIX_HOST`/`NEXT_PUBLIC_API_PREFIX` 是**构建期**变量；按 [components/frontend.md](components/frontend.md) 重新构建镜像；运行期 env 只影响 server-side rewrites |
| HPA 不生效 | metrics-server 未安装/未 Ready；`kubectl -n mind-base get hpa` 看 Unknown；资源 requests 是否设置；安装 metrics-server 后 HPA 自动接管 |
| PVC 迁移后 Pending | local-path PV 绑定旧节点；按 [04-operations.md](04-operations.md) §2.2 备份、删 PVC/重建；不要只改 nodeSelector |
| Pod 日志重启后丢失 | 日志卷是 emptyDir；接外部日志采集或持久化；见 [04-operations.md](04-operations.md) §7。app-ts 为 stdout-only（`LOG__FILE_ENABLED=false`）；app-admin 资金审计 JSONL 也写 emptyDir，Pod 重建即丢，需外部采集 |
| 入口/内部证书过期 | 替换对应 TLS Secret 并重启：`openresty`、`apisix`、`app-content`、`postgres`、`app-pay`；检查 SAN/CA 链与 `dev-ca.crt` |

## 3. 已知限制（上线前评估）

1. **内网默认未强制 TLS**：K8s 清单的 app-ts/app-user/app-cloud/app-admin/app-sandbox/app-content-mcp 监听 HTTP；入口、APISIX 9443、app-content、app-pay、PostgreSQL 使用 TLS；app-pay → app-pay-mysql 走 `sslMode=REQUIRED`（MySQL 8 自签证书，不校验证书）；APISIX→app-content/app-pay 虽走 HTTPS，但当前仅加密、不校验证书（见 item 12）；其他 MySQL/Redis/Mongo/MinIO 访问为明文；需在可信 VPC + NetworkPolicy 内运行。
2. **K8s 与 Compose 的协议差异已对齐**：Compose 用 HTTPS 内网；K8s 组件清单显式覆盖为 HTTP，网关共享配置在 K8s 运行时做定向改写（APISIX `APISIX_TOPOLOGY=k8s`；OpenResty 启动脚本改写上游 map）。新增内部调用时必须在组件清单给出 HTTP 覆盖（或为 K8s 提供证书并启用 TLS）；改共享网关模板时请同时检查这两处改写。协议矩阵见 [01-prerequisites.md](01-prerequisites.md) §4。
3. **单副本/无 HA**：MySQL、app-pay-mysql、Mongo、Redis、Postgres、MinIO 均为单 StatefulSet；app-sandbox 单副本；OpenSandbox lifecycle server 单副本；app-pay/app-admin 单副本。生产高可用需外置托管/Operator 并调整连接与配置。
4. **`local-path` 节点绑定**：数据库 PVC 绑定首次调度节点；节点故障/迁移需按 [04-operations.md](04-operations.md) §2.2 处理；无自动漂移。
5. **备份、监控、NetworkPolicy、cert-manager 未内置**：需自行补齐；其中备份是硬要求。
6. **管理台 UI 未随清单部署**：仅 app-admin API；需本地 `frontend-admin` 或单独部署；UI 不在集群时注意访问来源限制。
7. **Higress 默认不随集群部署**：`AI_GATEWAY__BASE_URL` 仍指向 `http://higress:8080/v1`；必须在 `mindbase-env` 设置外部网关地址（app-ts/app-cloud 均映射）或取消注释集群内 Higress 并配置 Provider/路由/消费者，否则所有 AI 调用失败。
8. **Higress 镜像为滚动 `latest`**：生产用 digest 固定；`higress-data` 为单 PVC/RWO，扩容/迁移需备份。
9. **OpenSandbox 限制**：默认 Linux 容器隔离，不是强多租户边界；生产需评估 gVisor/Kata、egress、镜像白名单；`fast-sandbox`（Firecracker）/node-agent 默认关闭；server 升级会短暂中断 API；sandbox Pod 池依赖节点资源。
10. **`app-content-mcp` TLS 默认关闭**：跨主机/外部 MCP 客户端需创建 `app-content-mcp-certs` 并开启 TLS；否则仅集群内 HTTP。
11. **Redis 版本/端口差异**：K8s 为单端口明文 6379，Compose 为 TLS 6379 + 明文 6380；`.env` 里 `REDIS__URL` 的 scheme/端口需按部署形态区分（K8s 用 `redis://`）；HLS 已按 K8s 调整为 6379/DB1 回退 db0。
12. **证书与信任链**：入口正式证书替换后保留内部 `dev-ca.crt` 信任链；若全面改为公网 CA 的内部证书，需同步更新 `apisix-tls`、`app-board-certs`、`postgres-tls`、`app-pay-tls`、`app-content-mcp-certs` 及对应挂载/校验逻辑。**APISIX→app-content/app-pay 的上游 HTTPS 当前仅加密、不校验证书**（APISIX 版本/配置限制，见 [components/apisix.md](components/apisix.md)）；`app-board-certs/dev-ca.crt` 只是并入 APISIX `/tmp/ca-bundle.crt` 的 cosocket trust store，不是上游校验锚。待 APISIX 升级支持 upstream TLS 校验后启用 `tls.verify`，并在之前用 NetworkPolicy 收紧内网访问。
13. **日志与审计**：`app-ts` 输出为 stdout-only（清单 `LOG__FILE_ENABLED=false`；旧键名 `LOG__FILEENABLED` 无效，已修正）；app-admin/app-cloud/app-user/app-sandbox 已补 pod `securityContext.fsGroup`（app-content/app-content-mcp 原有），使 `/app/logs` 可写；所有日志卷仍为 emptyDir，Pod 重建即丢；app-admin 资金审计 JSONL 同样落 emptyDir，生产需外部采集/持久化。
14. **Office 文档渲染**：`app-ts` 默认 `officeRender.backend=http`，依赖 Gotenberg（`http://gotenberg:3000`）；K8s base 清单未部署 Gotenberg，Office 导出/渲染类能力需自行部署并调整配置，或改 `officeRender.backend=soffice` 并确认镜像内有 LibreOffice。
15. **前端构建期变量**：`NEXT_PUBLIC_API_URL`、`NEXT_PUBLIC_API_PREFIX`、`NEXT_PUBLIC_APISIX_HOST`、`MINIO_PROXY_DEST` 在构建时写死；K8s 运行期 env 不能改变浏览器端 API 地址，换域名需重建镜像。
16. **MCP OAuth 2.1 公开 origin 默认仍为 localhost**：K8s 清单已可选映射 5 个 `MCP_OAUTH_*` URL 键（app-user 4 项、app-content-mcp 3 项，optional `secretKeyRef` → `mindbase-env`），但**缺失/为空时不注入**，服务仍用镜像默认 `https://localhost` 系（issuer/API base/同意页/resource/PRM 均指向 localhost）。对外部署须在 `.env`/`.env.k8s` 同时设置完整 5 项并重建 `mindbase-env` 与 app-user / app-content-mcp Pod，且保证 PRM `resource` 与实际入口一致；仅内部调用/API Key 场景可不启用 OAuth（secret 留空）。另外 OAuth AS 当前无独立审计表（仅 AccessLog/metrics 与 RS 认证/拒绝日志），DCR 匿名开放仅靠网关限流。

## 4. 快速诊断命令

```bash
# 某组件全量状态
kubectl -n mind-base get deploy,statefulset,pod,svc,pvc,events -o wide

# 看 Pod 启动/探针失败原因
kubectl -n mind-base describe pod -l app=app-ts | tail -60
kubectl -n mind-base logs deploy/app-ts --tail=100
kubectl -n mind-base logs deploy/app-ts --previous --tail=50

# OpenSandbox
kubectl -n opensandbox-system get deploy,pod,svc,pvc
kubectl -n opensandbox get pool,pod
kubectl -n opensandbox-system logs deploy/opensandbox-server --tail=100

# 验证 Secret 键存在（不打印值）
kubectl -n mind-base get secret mindbase-env -o jsonpath='{range $k,$v := .data}{$k}{"\n"}{end}' | sort

# 验证三个 APISIX consumer key 存在且互不相同（只输出 sha256，不打印明文）
for k in APISIX_CONSUMER_KEY APISIX_MCP_KEY APISIX_SANDBOX_KEY; do
  printf '%s ' "$k"
  kubectl -n mind-base get secret mindbase-env -o jsonpath="{.data.$k}" | base64 -d | sha256sum | cut -d' ' -f1
done

# 查看 APISIX 渲染期重复 key 告警（不输出 key 值）
kubectl -n mind-base logs deploy/apisix --tail=200 | grep -i "WARNING: APISIX_.*KEY" || echo "no-duplicate-key-warning"

# 验证 ConfigMap/Secret 挂载与 env
kubectl -n mind-base exec deploy/app-ts -- env | grep -E "MINIO__|APP_CLOUD__|APP_PAY__|AI_GATEWAY__|SANDBOX__|CONTENT_MCP__|LOG__FILE_ENABLED|APISIX_.*_KEY" | sed "s/=.*/=<set>/"
```
