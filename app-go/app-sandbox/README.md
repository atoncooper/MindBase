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
# 配置 MySQL、OpenSandbox 和 MinIO 后，在服务目录启动或测试
cd app-go/app-sandbox
go run .
go test ./...
```

正式进程只支持 OpenSandbox 和 MinIO；离线测试使用 `tests/testutil/` 中的替身，不会执行真实代码。

## 本地缓存与权威数据

- 本地 YAML 配置在进程启动时加载；会员档位与分档资源配额目录在进程内缓存，默认有效期由 `quota.appPay.cacheTtlMs` 配置（默认 60 秒）。不同实例的缓存相互独立，更新不保证立即同步。
- 命中本地缓存直接返回；未命中或过期时通过 app-pay 内部 API 获取会员和配额目录，app-pay 再访问其权威存储。暂不接入 Redis；app-sandbox 不直接读取支付数据库。
- app-pay 不可用时，会员查询降级为免费档并按缓存 TTL 保存；配额目录保留最近成功快照，尚无快照时回退本地 YAML。目录刷新失败后间隔 10 秒再试；已有快照过期时异步刷新；服务持续不可用时会继续使用旧快照，直到刷新成功。
- 每日实际用量、租约、执行状态和审计不使用这层缓存：用量检查从仓库读取。用量读取失败时沿用现有可用性优先策略，跳过本次日额度检查。

## 代码结构

- `main.go` 嵌入默认配置并启动 `internal/app`；`internal/app` 完成依赖装配和服务生命周期管理。
- `internal/router` 负责 HTTP 参数和鉴权，`internal/dto` 定义请求、响应及映射；`internal/service` 编排执行、租约、产物和配额等业务，准入队列在 `internal/service/admission`。
- `internal/repo` 负责数据访问，`internal/model` 是持久化模型；`internal/runtime` 定义并适配沙箱运行时。
- `internal/infra/db` 管理数据库连接与迁移，`internal/infra/metrics` 提供指标实现，`internal/infra/storage` 提供 MinIO 存储适配器；存储契约位于 `internal/contracts/artifact`，共享的路径和对象键处理位于 `internal/utils`。
- `tests/` 保存黑盒测试，内存仓库、运行时和存储测试替身位于 `tests/testutil/`；生产进程使用 MySQL 仓库。service 中的业务命令、结果和依赖结构体按业务用途保留；本次整理的文件、产物与执行输出 HTTP 结构由 DTO 层维护。

执行、租约、工作区、产物生命周期与包管理目前仍在同一个 service 包中相互协作。拆分这些业务包前需先抽取其依赖契约，避免循环依赖；调整不应改变执行状态机、租约、鉴权和持久化语义。

## 文档

- 实现：本目录 `internal/`；与 app-ts 的调用契约见 `internal/router/` 和 `app-ts/src/tools/code/`
- 架构：[docs/architecture/architecture.md](../../docs/architecture/architecture.md)
- 部署：[docs/deploy/standard.md](../../docs/deploy/standard.md) §8、[app-sandbox 部署](../../docs/kubernetes/components/app-sandbox.md)
