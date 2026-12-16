# app-sandbox — 代码执行控制层（Go）

代码执行控制层：租约复用、档位配额、审计、异步执行与 SSE、超时/取消、内存准入、workspace 文件工具、产物读取与回收。实际执行由 OpenSandbox 运行时提供，app-ts 经 APISIX `/internal/sandbox/*` 调用本服务。

## 端口与入口

- 容器端口：`8017`（HTTP，仅回环；TLS 由 `sandbox-tls` sidecar/上游负责）；`/health`、`/ready`、`/metrics`。
- 对外不暴露；APISIX 路由 `/internal/sandbox/v1/*`；管理面仅 app-admin 调用。

## 部署

- 单机 Compose：默认主栈已包含 `app-sandbox` + `sandbox-tls` + `opensandbox-server`；单独拉起：`docker compose up -d app-sandbox sandbox-tls opensandbox-server`。
- 首次部署先构建硬化运行镜像：`bash deploy/sandbox/build.sh`；镜像名默认写在 `default.yaml` 的 `runtime.image`，需要换镜像时改配置（或用 compose override 设 `SANDBOX__RUNTIME__IMAGE`）。
- 沙箱 env：`OPENSANDBOX_API_KEY`（两侧同值）、`SANDBOX_ADMIN_TOKEN`、`SANDBOX__ENABLED=true`（app-ts 侧）；详见 [standard](../../docs/deploy/standard.md) §9。
- K8s：控制层在 `deploy/k8s/30-apps/app-sandbox.yaml`，运行时由 `deploy/k8s/40-sandbox/install.sh` 安装；见 [OpenSandbox 部署](../../docs/kubernetes/components/opensandbox.md)、[app-sandbox 部署](../../docs/kubernetes/components/app-sandbox.md) 与 [K8s 沙箱脚本说明](../../deploy/k8s/40-sandbox/README.md)。
- 单机 `opensandbox-server` 挂载宿主 Docker socket（≈ root），仅适合可信单机；多租户用 K8s 隔离。

## 本地运行与测试

```bash
# 本机 fake runtime 调试（不会真实隔离执行）
cd app-go/app-sandbox
SANDBOX__DATABASE__DSN='mysql+aiomysql://mind_base:<pass>@127.0.0.1:3306/mind_base' \
SANDBOX__AUTH__API_KEY='dev-key' SANDBOX__RUNTIME__TYPE=fake go run .
go test ./...
```

## 文档

- 实现：本目录 `internal/`；与 app-ts 的调用契约见 `internal/router/` 和 `app-ts/src/tools/code/`
- 架构：[docs/architecture/architecture.md](../../docs/architecture/architecture.md)
- 部署：[docs/deploy/standard.md](../../docs/deploy/standard.md) §8、[app-sandbox 部署](../../docs/kubernetes/components/app-sandbox.md)
