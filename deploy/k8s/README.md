# deploy/k8s — Kubernetes 清单目录

> **完整部署手册（权威）**：[docs/kubernetes/README.md](../../docs/kubernetes/README.md)（[组件分册](../../docs/kubernetes/components/README.md)）
> 部署文档包入口：[docs/deploy/README.md](../../docs/deploy/README.md) · 多包交付：[docs/deploy/packages.md](../../docs/deploy/packages.md)
> 沙箱运行时安装：[40-sandbox/README.md](40-sandbox/README.md)

本目录只包含 **Kubernetes 清单实现**；Secret/ConfigMap 的一次性创建、环境变量分层、部署顺序、初始化、验证、节点分工、升级回滚和排障均以 [docs/kubernetes/README.md](../../docs/kubernetes/README.md) 为准。

**一键部署**：`bash deploy/k8s/bootstrap.sh` 会自动生成 `.env.k8s`、检查/生成开发证书、创建全部 Secret 与 ConfigMap、给数据节点打标签并 `kubectl apply -k`。默认走最小部署（`deploy/k8s-overlays/minimal`，不含沙箱）；`--with-sandbox` 启用沙箱（需先装 OpenSandbox），`--database-node <node>` 指定多节点集群的数据节点，`--skip-apply` 只做准备。详见脚本头部注释与手册 [02](../../docs/kubernetes/02-secrets-and-configmaps.md)、[03](../../docs/kubernetes/03-deploy-and-verify.md)。

**WSL 实验集群预检**：`bash deploy/k8s/wsl-lab-preflight.sh --env-file .env.lab --database-node k8s-worker1`（只读；不 apply、不打印密钥）。它检查节点/CNI/存储/MetalLB/metrics-server、环境隔离、必需密钥、AI 网关可达性与证书；适用说明与门禁见 [WSL 实验集群企业级部署指导](../../docs/kubernetes/06-wsl-lab-enterprise-playbook.md)。

## 目录结构

```text
deploy/k8s/
├── 00-namespace.yaml          # namespace: mind-base
├── kustomization.yaml         # base：resources / configMapGenerator / node-split / images 覆盖位
├── metallb.yaml               # 裸集群入口 LoadBalancer 地址池（需先装 MetalLB 本体）
├── bootstrap.sh               # 一条命令准备 Secret/ConfigMap/证书/标签并 apply
├── 20-data/                   # mysql / app-pay-mysql / mongo / redis / postgres / minio（PVC + 探针）
├── 30-apps/                   # app-ts / app-user / app-cloud / app-content(-mcp) / app-pay / app-admin
│                              # app-sandbox / frontend / apisix / openresty /（可选）higress
├── 40-sandbox/                # OpenSandbox 安装脚本/values/Pool/PDB/NetworkPolicy/smoke（见其 README）
└── components/node-split/     # 数据层钉到 mindbase.io/database=true 节点的 kustomize component + patches

另有 `deploy/k8s-overlays/minimal/`（兄弟目录，避免 kustomize 自引用）：不含 app-sandbox、app-ts `SANDBOX__ENABLED=false`。
```

## 基本使用（完整步骤见手册）

```bash
# 首选：一条命令（默认最小部署，不含沙箱）
bash deploy/k8s/bootstrap.sh
# 需要沙箱：先 bash deploy/k8s/40-sandbox/install.sh，再 bash deploy/k8s/bootstrap.sh --with-sandbox
# 多节点集群：bash deploy/k8s/bootstrap.sh --database-node <node>

# 等价的手工路径（先按手册准备 .env、证书并手工创建 Secret/ConfigMap 与数据节点标签）：
# kubectl apply -k deploy/k8s
kubectl -n mind-base get pods -w
```

- 入口 Service 名为 `nginx`（OpenResty，`type: LoadBalancer`）；无 Ingress；管理台 API/沙箱/Higress 控制台用 `port-forward`。
- `kustomization.yaml` 中 `30-apps/higress.yaml` 默认注释（参考部署把 Higress 放在集群外）；启用方案见 [docs/kubernetes/README.md](../../docs/kubernetes/README.md) 第 6 节（入口、域名、TLS 与 AI 网关）。
- 镜像升级集中在 `kustomization.yaml` 的 `images:` 块；生产建议固定 tag/digest。
- 节点分工由 `components/node-split` 常驻启用：数据层 StatefulSet 固定到带 label `mindbase.io/database=true` 的节点。`bootstrap.sh` 会自动给所选节点打标签（单节点集群自动选择；多节点用 `--database-node`）；手工 apply 时先执行 `kubectl label node <db-node> mindbase.io/database=true --overwrite`，否则数据 StatefulSet Pending。改节点需先备份并重建 PVC（见 [docs/kubernetes/04-operations.md](../../docs/kubernetes/04-operations.md) §2）。
- 修改本目录清单/默认值后，请同步更新 [docs/kubernetes/README.md](../../docs/kubernetes/README.md) 与对应组件分册（以及必要时 `docs/architecture/architecture.md`）。
