# deploy/k8s — Kubernetes 清单目录

> **完整部署手册（权威）**：[docs/kubernetes/README.md](../../docs/kubernetes/README.md)（[组件分册](../../docs/kubernetes/components/README.md)）
> 部署文档包入口：[docs/deploy/README.md](../../docs/deploy/README.md) · 多包交付：[docs/deploy/packages.md](../../docs/deploy/packages.md)
> 沙箱运行时安装：[40-sandbox/README.md](40-sandbox/README.md)

本目录只包含 **Kubernetes 清单实现**；Secret/ConfigMap 的一次性创建、环境变量分层、部署顺序、初始化、验证、节点分工、升级回滚和排障均以 [docs/kubernetes/README.md](../../docs/kubernetes/README.md) 为准。

## 目录结构

```text
deploy/k8s/
├── 00-namespace.yaml          # namespace: mind-base
├── kustomization.yaml         # base：resources / configMapGenerator / node-split / images 覆盖位
├── metallb.yaml               # 裸集群入口 LoadBalancer 地址池（需先装 MetalLB 本体）
├── 20-data/                   # mysql / app-pay-mysql / mongo / redis / postgres / minio（PVC + 探针）
├── 30-apps/                   # app-ts / app-user / app-cloud / app-content(-mcp) / app-pay / app-admin
│                              # app-sandbox / frontend / apisix / openresty /（可选）higress
├── 40-sandbox/                # OpenSandbox 安装脚本/values/Pool/PDB/NetworkPolicy/smoke（见其 README）
└── components/node-split/     # 数据层钉 database 节点的 kustomize component + patches
```

## 基本使用（完整步骤见手册）

```bash
# 1) 先按手册准备 .env、主密钥、证书，并创建 Secret/ConfigMap
# 2) 需要沙箱时先安装 OpenSandbox（40-sandbox/README.md）
kubectl apply -k deploy/k8s
kubectl -n mind-base get pods -w
```

- 入口 Service 名为 `nginx`（OpenResty，`type: LoadBalancer`）；无 Ingress；管理台 API/沙箱/Higress 控制台用 `port-forward`。
- `kustomization.yaml` 中 `30-apps/higress.yaml` 默认注释（参考部署把 Higress 放在集群外）；启用方案见 [docs/kubernetes/README.md](../../docs/kubernetes/README.md) 第 6 节（入口、域名、TLS 与 AI 网关）。
- 镜像升级集中在 `kustomization.yaml` 的 `images:` 块；生产建议固定 tag/digest。
- 节点分工由 `components/node-split` 常驻启用；首次部署前须把 patches 的 hostname 改成实际数据库节点或注释该 component（否则数据 StatefulSet Pending）；改节点需先备份并重建 PVC（见 [docs/kubernetes/04-operations.md](../../docs/kubernetes/04-operations.md) §2）。
- 修改本目录清单/默认值后，请同步更新 [docs/kubernetes/README.md](../../docs/kubernetes/README.md) 与对应组件分册（以及必要时 `docs/architecture/architecture.md`）。
