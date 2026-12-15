# MindBase 文档

> `docs/` 只保留**部署、开发、架构、参考**四类必要文档；实现细节以代码和各服务 `README.md` 为准，不再在 docs 中展开。
> 项目介绍看根 [README](../README.md)；完整 API 看 [api/README.md](../api/README.md)；变更记录看 [CHANGELOG.md](../CHANGELOG.md)。

## 快速入口

| 我要… | 直接看 |
|---|---|
| 第一次把系统跑起来 | [deploy/quick-start.md](deploy/quick-start.md) |
| 生产规范化部署 | [deploy/standard.md](deploy/standard.md) |
| Kubernetes 部署 | [kubernetes/README.md](kubernetes/README.md)（[按组件](kubernetes/components/README.md)） |
| 按多个包交付/分发 | [deploy/packages.md](deploy/packages.md) |
| 部署文档包总览 | [deploy/README.md](deploy/README.md) |
| 本地开发 | [development/getting-started.md](development/getting-started.md) |
| 架构/端口/路由/数据归属 | [architecture/architecture.md](architecture/architecture.md) |
| 配置与密钥 | [architecture/configuration.md](architecture/configuration.md) |
| 完整 API 参考 | [../api/README.md](../api/README.md) |
| 常见问题 | [reference/faq.md](reference/faq.md) |

## 目录结构

```text
docs/
├── README.md                  # 本页
├── deploy/                    # 部署与运维（可独立分发的文档包）
│   ├── README.md              # 总览/选型/默认栈/健康检查
│   ├── quick-start.md         # 单机快速部署
│   ├── standard.md            # 规范化生产部署
│   └── packages.md            # 多包分发与交付
├── kubernetes/                # K8s 部署手册（独立目录；按组件分册）
│   ├── README.md              # 总览、拓扑、组件索引、最短路径
│   ├── 01-prerequisites.md    # 集群/节点/镜像/网络/MetalLB
│   ├── 02-secrets-and-configmaps.md
│   ├── 03-deploy-and-verify.md
│   ├── 04-operations.md
│   ├── 05-troubleshooting.md
│   └── components/            # 19 个组件部署分册（README.md 为索引）
├── development/               # 本地开发与工程
│   ├── README.md
│   ├── getting-started.md
│   ├── project-structure.md
│   ├── mikro-orm.md
│   └── vscode-setup.md
├── architecture/              # 架构与平台（精讲，不重复代码）
│   ├── README.md
│   ├── architecture.md
│   ├── configuration.md
│   ├── tls.md
│   ├── openresty-edge.md
│   ├── logging.md
│   ├── auth-google-oauth.md
│   └── service-key-auth.md
└── reference/                 # 速查/参考
    ├── README.md
    ├── api.md
    └── faq.md
```

## 按角色阅读

| 角色 | 推荐顺序 |
|---|---|
| 首次部署 | [deploy/quick-start.md](deploy/quick-start.md) → [deploy/README.md](deploy/README.md) → [reference/faq.md](reference/faq.md) |
| 运维/DevOps | [deploy/standard.md](deploy/standard.md) → [kubernetes/README.md](kubernetes/README.md) → [architecture/tls.md](architecture/tls.md)、[architecture/openresty-edge.md](architecture/openresty-edge.md)、[architecture/logging.md](architecture/logging.md) |
| 发布/交付 | [deploy/packages.md](deploy/packages.md) → [deploy/standard.md](deploy/standard.md) → [kubernetes/README.md](kubernetes/README.md) |
| 后端/平台开发 | [development/project-structure.md](development/project-structure.md) → [architecture/architecture.md](architecture/architecture.md) → [architecture/configuration.md](architecture/configuration.md) → 各服务 `README.md` 与代码 |
| 前端开发 | [../api/README.md](../api/README.md) → [reference/api.md](reference/api.md) → `frontendv2/`、`frontend-admin/` 代码 |
| 安全/审计 | [architecture/auth-google-oauth.md](architecture/auth-google-oauth.md)、[architecture/service-key-auth.md](architecture/service-key-auth.md)、[architecture/tls.md](architecture/tls.md) → [deploy/standard.md](deploy/standard.md) |

## 部署文档包（deploy/）

| 分册 | 内容 |
|---|---|
| [deploy/README.md](deploy/README.md) | 路径选择、默认栈/profiles、通用约定、健康检查速查 |
| [deploy/quick-start.md](deploy/quick-start.md) | 单机快速部署：密钥、启动、Higress、登录、验证、FAQ |
| [deploy/standard.md](deploy/standard.md) | 规范化生产：流程/红线、密钥/证书、备份、升级、验收 |
| [kubernetes/README.md](kubernetes/README.md) | K8s 独立手册：总览/前置/Secret/部署验收/运维/排障，并按 19 个组件分册详述部署 |
| [deploy/packages.md](deploy/packages.md) | 多包分发：拓扑包、源码/镜像/K8s 清单交付、自检 |

K8s 手册独立在 `docs/kubernetes/`：[README.md](kubernetes/README.md)、[前置](kubernetes/01-prerequisites.md)、[Secret/ConfigMap](kubernetes/02-secrets-and-configmaps.md)、[部署验收](kubernetes/03-deploy-and-verify.md)、[运维](kubernetes/04-operations.md)、[排障](kubernetes/05-troubleshooting.md)、[组件分册](kubernetes/components/README.md)。

部署包级深度文档在 `deploy/`：两机分离 [deploy/docker/README.md](../deploy/docker/README.md)、K8s 清单 [deploy/k8s/README.md](../deploy/k8s/README.md)、K8s 沙箱 [deploy/k8s/40-sandbox/README.md](../deploy/k8s/40-sandbox/README.md)、沙箱镜像 [deploy/sandbox/README.md](../deploy/sandbox/README.md)。

## 文档约定

- **docs 只写必要内容**：部署步骤、开发上手、架构边界、接口/FAQ 速查；具体实现看代码、注释和各服务 `README.md`（README 只做简介与部署入口）。
- **已移除的内容**：`docs/ai/`、`docs/services/`、`docs/features/`、`docs/archive/` 以及过期的 `auth-token-security` 占位文档已删除；需要历史版本可查 git 历史。
- 新增能力优先更新代码注释、服务 `README.md` 和根 `README.md`；只有跨服务的部署/架构约定才写入 `docs/`。
- 文档/示例不得写真实密钥、token、密码或私有评测数据；归档/报告类产物不入库。

## 其他入口

- 根 [README.md](../README.md) · [API 参考](../api/README.md) · [CHANGELOG.md](../CHANGELOG.md)
- `AGENTS.md`（本地规范，不入 git）· `plan/`（本地设计文档，不入 git）
- 桌面端：[atoncooper/mind-base-desktop](https://github.com/atoncooper/mind-base-desktop)
