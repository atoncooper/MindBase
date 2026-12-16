# app-content-mcp — 内容域 MCP Server（Go）

内容域 MCP 工具面：把 app-content 的 board/note/quiz 能力以 12 个 MCP 工具暴露给 app-ts agent 等宿主；单进程、单端口、单 `/mcp` 端点。

## 端口与传输

- 容器端口：`8019`；`/mcp`（streamable-http，HTTPS）；`/health` 免认证探针。
- app-ts 经容器网络直连；APISIX 内部路由用于服务侧调用。

## 部署

- Compose：`docker compose up -d app-content-mcp`（默认主栈已包含）；依赖 `app-content` 与 APISIX 内部 consumer key（`APISIX_MCP_KEY`，旧 .env 留空时回落 `APISIX_CONSUMER_KEY`；K8s 必须显式提供）。
- K8s：`deploy/k8s/30-apps/app-content-mcp.yaml`；TLS 证书为可选 Secret `app-content-mcp-certs`。
- 主要 env：`CONTENTMCP__UPSTREAM__BASE_URL` / `UPSTREAM__API_KEY`、`CONTENTMCP__SERVER__AUTH_TOKEN` / `SERVICE_API_KEY`、`TLS__*`；详见 [configuration](../../docs/architecture/configuration.md)。

## 本地运行与测试

```bash
cd app-go/app-content-mcp && go run .
go test ./...   # tests/ 为黑盒 MCP 测试
```

## 文档

- 实现：本目录 `internal/mcp/`（12 工具契约）与 `internal/serve/`；架构：[docs/architecture/architecture.md](../../docs/architecture/architecture.md)
- 部署：[deploy/README](../../docs/deploy/README.md)；K8s：[app-content-mcp 部署](../../docs/kubernetes/components/app-content-mcp.md)
