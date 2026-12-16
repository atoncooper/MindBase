# app-content（笔记/测验/白板内容存储）部署

> 清单：[`deploy/k8s/30-apps/app-content.yaml`](../../../deploy/k8s/30-apps/app-content.yaml)。实现：[app-go/app-content/README.md](../../../app-go/app-content/README.md)。

## 1. 作用与依赖

内容域权威存储：笔记/锚点/修订/分享、测验与错题、白板文档；单进程单端口 HTTPS 8004，路径 `/board`、`/notes`、`/quiz`、`/tasks`、`/internal/*`。依赖主 MySQL（元数据/分享/测验）、Mongo（正文/修订/白板/题目）、Redis（缓存）；由 APISIX 转发用户与内部请求（`/internal/content` 类），app-content-mcp/app-ts 经内部接口读写。

## 2. 清单与资源

- Service `app-content`：ClusterIP，8004（HTTPS）；Deployment `app-content`：1 副本；镜像 `atoncooper/mind-base-app-content:latest`（`Always`）。
- Pod securityContext：`runAsNonRoot: true`、`runAsUser/runAsGroup/fsGroup: 65532`、`fsGroupChangePolicy: OnRootMismatch`；容器 `allowPrivilegeEscalation: false`、drop ALL。
- initContainer `wait-deps`（busybox）：等 `mysql:3306`、`mongo:27017`、`redis:6379`。
- envFrom 仅 `mindbase-defaults`；
  - Secret 显式映射 `RDBMS__URL`、`MONGO__URI`、`REDIS__URL`；库名/前缀（`CONTENT__DATABASE__MONGO__DATABASE=mind_base`、`CONTENT__DATABASE__MONGO__BOARD_DATABASE=MindBase`、`CONTENT__DATABASE__REDIS__KEY_PREFIX=mind-base:`）来自 `mindbase-defaults`；
  - 显式 env：`CONTENT__INTERNAL_API_KEY`（Secret `APISIX_CONSUMER_KEY`）、`CONTENT__LOG__OUTPUT=both`、`CONTENT__SERVER__TLS__ENABLED=true`、`CONTENT__SERVER__TLS__CERT=/app/certs/server.crt`、`CONTENT__SERVER__TLS__KEY=/app/certs/server.key`。
- 挂载：`logs` emptyDir→`/app/logs`（fsGroup 65532 保证 lumberjack 可写）；`tls` Secret `app-board-certs`→`/app/certs`（只读；含 server.crt/server.key/dev-ca.crt）。
- 探针：startup/readiness/liveness `GET /health` **HTTPS 8004**（5s×12 / 10s / 30s）；TLS 证书加载失败会卡 startup。
- 资源：requests 100m/192Mi，limits 1250m/1536Mi（原三服务之和）。

## 3. 部署步骤

```bash
# 前置：app-board-certs Secret；mindbase-env 中 RDBMS__URL / MONGO__URI / REDIS__URL / APISIX_CONSUMER_KEY
kubectl apply -k deploy/k8s
kubectl -n mind-base rollout status deploy/app-content --timeout=180s
```

## 4. 验证

```bash
kubectl -n mind-base get deploy,pod -l app=app-content -o wide
kubectl -n mind-base logs deploy/app-content --tail=100
kubectl -n mind-base port-forward svc/app-content 8004:8004 &
curl -kfsS https://127.0.0.1:8004/health
# 业务：笔记创建/保存/分享、测验、白板；管理台分享审核
```

期望：Pod Ready；HTTPS `/health` 200；日志无 MongoDB/MySQL/Redis 连接错误、无证书加载失败；APISIX 到 app-content 的 HTTPS 上游可完成握手（注意：当前仅加密、**不校验证书**；`app-board-certs/dev-ca.crt` 只是并入 APISIX `/tmp/ca-bundle.crt` 的 cosocket trust store，不是上游校验锚）。

## 5. 配置、升级与排障

- **数据库来源**：app-content 兼容 `CONTENT__DATABASE__MYSQL__URL`、`RDBMS__URL` 及旧 `APPBOARD__*`；冲突值会启动失败；K8s 使用 Secret 共享 URL + ConfigMap 默认库名/前缀。
- **TLS**：必须提供 `app-board-certs`（`server.crt`/`server.key`）；APISIX 挂载同一 Secret 的 `dev-ca.crt` 仅并入 cosocket trust store（`/tmp/ca-bundle.crt`），当前普通 HTTPS upstream 未开启 `tls.verify`，**不校验证书**（见 [05-troubleshooting.md](../05-troubleshooting.md) 已知限制 12）。更换证书时同步更新 Secret 并滚动重启 app-content 与 apisix；上游身份校验待 APISIX 模板补齐并验证后再收紧。
- **升级/回滚**：固定镜像 tag；备份 MySQL/Mongo；主库 schema 变更由服务幂等迁移，回滚注意兼容；单副本升级中断短暂。
- **扩缩容**：可水平扩（无状态；数据在 DB）；注意 Mongo/MySQL/Redis 连接池与 `max_open_conns`（MySQL 默认 20）；PDB 未内置，生产可补。
- **健康检查失败**：`/health` 任一域 MySQL 不可达会 503；Mongo/Redis 降级不摘节点但功能受影响；看 logs。
- **TLS/证书错误**：`app-board-certs` 键名/内容、SAN、有效期；Pod 是否重启；APISIX 到 8004 的 TCP/TLS 握手是否成功（当前不校验服务端证书，502 先查上游监听与证书加载）。
- **401/内部接口**：`CONTENT__INTERNAL_API_KEY` 与调用方（app-content-mcp/app-ts/APISIX 注入）一致；`APISIX_CONSUMER_KEY` 变更后需重启。
