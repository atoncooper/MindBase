# 部署包与多包分发

> 部署文档包 · 交付分册。定义“下发哪些包、每个包包含什么、怎么打包/校验”。
> 安装步骤：[quick-start.md](quick-start.md) / [standard.md](standard.md) / [K8s 手册](../kubernetes/README.md)；清单实现见 `deploy/docker`、`deploy/k8s`、`deploy/sandbox` 下各 README。

## 1. 拓扑包

| 包 | 适用 | 核心资产 | 入口 |
|---|---|---|---|
| `compose-single-node` | 单机体验/POC/小团队生产 | 根 compose + `compose/`、`apisix/`、`openresty/`、`deploy/config/`、`scripts/`、`db/`、源码或镜像 | [quick-start](quick-start.md) / [standard](standard.md) |
| `compose-split` | 两机分离（边缘/数据与后端） | `deploy/docker/`、`deploy/config/`、`deploy/docker/opensandbox/` | [deploy/docker/README](../../deploy/docker/README.md) |
| `kubernetes` | 集群、隔离、多租户 | `deploy/k8s/`、`deploy/k8s/40-sandbox/`、镜像 | [K8s 手册](../kubernetes/README.md) |
| `sandbox-runtime` | 代码执行/科研沙箱（可叠加） | `deploy/sandbox/`、`deploy/docker/opensandbox/`、`deploy/k8s/40-sandbox/` | [deploy/sandbox/README](../../deploy/sandbox/README.md) |
| `eval` | agent/RAG 评测（**非生产**） | `app-ts/test/agent-eval/`、`app-ts/test/rag-eval/` | 各自 README |

## 2. 交付格式

| 格式 | 适合 | 包含 | 接收方 |
|---|---|---|---|
| **源码包** | 有构建能力/审计/内网构建 | 源码 + compose/配置 + 文档 | `docker compose build`（首次） |
| **镜像包** | 不构建/网络受限/固定产物 | `docker save` 离线镜像 tar + compose/配置/文档，不含源码 | `docker load` 后启动；目标机准备 `.env`/证书 |
| **K8s 清单包** | 已有集群/镜像仓库 | `deploy/k8s/` 清单 + 镜像版本 + Secret/ConfigMap 说明 | 按 [K8s 手册](../kubernetes/README.md) 部署 |

> 根 compose 第一方镜像多为 `pull_policy: never`，`docker compose pull` 不拉新版本。用镜像仓库分发时需通过 compose override 改为 `missing` 并固定 tag/digest；否则用镜像 tar `docker load`。

## 3. 怎么选

| 场景 | 拓扑 | 格式 |
|---|---|---|
| 首次体验/验收 | single-node | 源码 |
| 单机生产（可控 TLS/备份） | single-node | 镜像包（推荐）或源码 |
| 入口/存储与后端分离 | compose-split | 源码/镜像 |
| 多副本/隔离/多租户沙箱 | kubernetes | K8s 清单包 |
| 只加沙箱能力 | sandbox-runtime | 镜像/清单 |
| agent/RAG 质量回归 | eval | 源码（内部） |

## 4. 单机 Compose 包

源码包（仓库根）：

```bash
git rev-parse HEAD && git status --short
git archive --format=tar.gz --prefix=mindbase-src-<version>/ -o ../mindbase-src-<version>.tar.gz HEAD
sha256sum ../mindbase-src-<version>.tar.gz   # Windows: Get-FileHash -Algorithm SHA256
```

镜像包（构建机默认栈 + AI 网关；第三方镜像需先在本机存在）：

```bash
docker compose build
docker compose --profile ai build
# 第三方镜像（mysql/mongo/redis/pgvector/minio/Higress/OpenSandbox）确保本机已有
( docker compose config --images; docker compose --profile ai config --images ) | sort -u > /tmp/mindbase-images.txt
while read -r img; do docker image inspect "$img" >/dev/null 2>&1 || echo "MISSING: $img"; done < /tmp/mindbase-images.txt
docker save -o mindbase-images-<version>.tar $(cat /tmp/mindbase-images.txt)
sha256sum mindbase-images-<version>.tar
```

目标机：`docker load -i mindbase-images-<version>.tar` → 准备 `.env`/主密钥 → `docker compose up -d` → `docker compose --profile ai up -d`（详见 [quick-start](quick-start.md)）。

## 5. 两机与 K8s 包

- **两机（compose-split）**：资产为 `deploy/docker/` + `deploy/config/` + 源码/镜像；server1 边缘（certs/frontend/minio/apisix/openresty），server2 数据+后端；主 MySQL 用外部实例；不含控制层沙箱。完整命令见 [deploy/docker/README](../../deploy/docker/README.md)。
- **Kubernetes**：资产为 `deploy/k8s/` + `deploy/k8s/40-sandbox/` + 镜像；Secret/ConfigMap 在目标集群创建，不随包分发；步骤、组件部署与已知限制见 [K8s 手册](../kubernetes/README.md)（按组件：[components/](../kubernetes/components/README.md)）。
- **沙箱运行时**：`deploy/sandbox/` 构建硬化镜像；单机/K8s 清单分别见 [opensandbox](../../deploy/docker/opensandbox/README.md)、[K8s 沙箱](../../deploy/k8s/40-sandbox/README.md)。
- **评测包**：`app-ts/test/{agent-eval,rag-eval}/`，独立栈，非生产；密钥不进包。

## 6. 交付目录与版本记录

```text
mindbase-deploy-<version>/
├── VERSION / RELEASE.md       # commit、镜像 tag+digest、校验和、升级/回滚说明
├── README.md                  # 指向 docs/deploy
├── docs/deploy/               # 部署文档包
├── docs/kubernetes/           # K8s 部署手册（独立目录，按组件分册）
├── .env.example
├── docker-compose.yml / compose/ / apisix/ / openresty/ / deploy/config/
├── deploy/{docker,k8s,sandbox}/（按包类型）
├── scripts/ / db/system.sql
├── source/ 或 images/ + checksums.sha256
```

`RELEASE.md` 至少记录：版本/commit、镜像 tag+digest、包类型、SHA256、依赖 profile（默认 + `ai`）、升级/回滚步骤、已知限制/未验证项。

## 7. 禁止下发的文件

`.env`、`secrets/`、`app-pay/certs/`、`data/`、`logs/`、`**/opencode_go_key.txt`、`**/*.local.yaml`、`**/config/local.yaml`、私有评测数据/报告、`node_modules/`、`.git/`。

## 8. 下发前自检

- [ ] 无密钥/私钥/真实数据/日志；`.env.example` 为最新；
- [ ] 源码包 commit 正确；镜像包已 `docker load` 验证 tag 与 compose 一致；
- [ ] app-ts 镜像无内置 `.env`/test：

```bash
docker run --rm --entrypoint sh atoncooper/mind-base-app-ts:latest -c 'test ! -e /app/.env && echo CLEAN || echo LEAKED'
docker run --rm --entrypoint sh atoncooper/mind-base-app-ts:latest -c 'test ! -e /app/test && echo NO_TEST || echo HAS_TEST'
```

- [ ] 历史镜像若曾含 `.env`：按密钥泄露处理并轮换；
- [ ] 交付含版本、校验和、回滚方式与接收方文档入口。

## 9. 相关文档

- [README.md](README.md)、[quick-start.md](quick-start.md)、[standard.md](standard.md)、[K8s 手册](../kubernetes/README.md)
- [deploy/docker/README.md](../../deploy/docker/README.md)、[deploy/k8s/README.md](../../deploy/k8s/README.md)、[deploy/k8s/40-sandbox/README.md](../../deploy/k8s/40-sandbox/README.md)、[deploy/sandbox/README.md](../../deploy/sandbox/README.md)
- [agent-eval](../../app-ts/test/agent-eval/README.md)、[rag-eval](../../app-ts/test/rag-eval/README.md)
