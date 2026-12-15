# app-content — 内容域服务（Go）

MindBase 的内容域权威服务，合并笔记（notes）、测验（quiz）、思维导图/白板（board）三域：单进程、单端口 HTTPS，三域共享同一 Gin 引擎与 HTTP server。

## 端口与入口

- 容器端口：`8004`（HTTPS，三域共用）；`/health` 健康探针；Compose 仅映射回环 `127.0.0.1:8004`。
- 对外由 APISIX 路由 `/notes*`、`/quiz/*`、`/board/*` 等进入；MCP 工具经 `app-content-mcp` 调用内部接口。

## 部署

- Compose：`docker compose up -d app-content`（默认主栈已包含）。从旧三服务升级时先移除占用 8004/8008/8011 的旧容器。
- K8s：`deploy/k8s/30-apps/app-content.yaml`；TLS 证书来自 Secret `app-board-certs`，详见 [app-content 部署](../../docs/kubernetes/components/app-content.md)。
- 关键配置：`CONTENT__DATABASE__MYSQL__URL` / `MONGO__URI` / `REDIS__URL`、`CONTENT__INTERNAL_API_KEY`（与 `APISIX_CONSUMER_KEY` 同值）；HTTPS 默认开启。

## 本地运行与测试

```bash
cd app-go/app-content && go run ./cmd/app-content
go test ./...
```

## 文档

- 实现：本目录 `internal/{board,note,quiz}/` 与三域路由/存储
- MCP 工具面：[app-content-mcp](../app-content-mcp/README.md)
- 架构：[docs/architecture/architecture.md](../../docs/architecture/architecture.md)
- 部署：[deploy/README](../../docs/deploy/README.md)；配置：[configuration](../../docs/architecture/configuration.md)
