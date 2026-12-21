# app-cloud — 云盘服务（Go + Gin）

MindBase 的云盘权威服务：分块上传与断点续传、文件夹树、配额记账、分享/回收站、文档解析与向量化任务状态、HLS 媒体处理、工作区等；AI 能力（切块/embedding/检索引擎）由 app-ts 提供。

## 端口与入口

- 容器端口：`8007`（HTTPS）；`/health` 健康探针；Compose 回环映射 `8007-8009` 支持多实例。
- 用户请求经 OpenResty/APISIX 进入；上传字节走 MinIO 预签名，不经过业务网关。

## 部署

- Compose：`docker compose up -d app-cloud`（默认主栈已包含）；依赖 MySQL、MinIO、Redis（上传会话/配额预占/HLS/清理 outbox；Redis 不可达时服务启动失败）；Mongo 按文档解析能力可选；AI 能力需 app-ts 可达。
- 多实例：支持 `APP_CLOUD_ATTEST_SECRET` 同值下横向扩展；K8s 默认 2 副本 + HPA（2–6），见 [app-cloud 部署](../../docs/kubernetes/components/app-cloud.md)。
- 配置：`default.yaml` + `APPCLOUD__` 环境变量；容量/配额、管线 worker 等在配置中调整。

## 本地运行与测试

```bash
cd app-go/app-cloud && go run ./cmd/app-cloud   # 需 MySQL/MinIO 等依赖
go test ./...
```

## 文档

- 实现：本目录 `internal/`（上传/配额/分享/回收站/解析与状态机）；压测：[jmeter/README.md](jmeter/README.md)
- 架构：[docs/architecture/architecture.md](../../docs/architecture/architecture.md)；部署：[docs/deploy/README.md](../../docs/deploy/README.md)；配置：[docs/architecture/configuration.md](../../docs/architecture/configuration.md)
