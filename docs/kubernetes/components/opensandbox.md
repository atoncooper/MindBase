# OpenSandbox 运行时（K8s）部署

> 脚本与清单：[`deploy/k8s/40-sandbox/`](../../../deploy/k8s/40-sandbox/README.md)。控制层：[app-sandbox.md](app-sandbox.md)。

## 1. 架构与命名空间

```text
app-ts ──APISIX /internal/sandbox/v1/*──► app-sandbox (ns mind-base :8017)
                                              │ lifecycle REST (OPEN-SANDBOX-API-KEY)
                                              ▼
                            opensandbox-server (ns opensandbox-system :80)
                                              │ BatchSandbox / Pool CRs
                                              ▼
                            opensandbox-controller ──► sandbox Pods (ns opensandbox)
                                              ▲
                    execd traffic ──► opensandbox-ingress-gateway (:80 / :28888)
```

- `opensandbox-system`：OpenSandbox 控制面（CRDs/RBAC、controller、ingress-gateway、server、PDB；可选 NetworkPolicy/ServiceMonitor）。
- `opensandbox`：sandbox 工作负载（`Pool` + sandbox Pods；默认 `pool-python`）。
- `mind-base`：`app-sandbox` 与 `opensandbox-api-key` Secret（与 `opensandbox-system` 中同值）。

依赖：K8s ≥1.21、Helm 3、git、可拉取开放沙箱镜像（`sandbox-registry.cn-zhangjiakou.cr.aliyuncs.com/opensandbox/*`，海外/私有仓库需转存）；`OPENSANDBOX_API_KEY`（随机，与 app-sandbox 共用）；K8s 节点资源/StorageClass（沙箱 Pod 用 emptyDir，不占 PVC）。

## 2. 目录与版本

```text
deploy/k8s/40-sandbox/
├── install.sh / preflight.sh / uninstall.sh
├── values/opensandbox.yaml           # 公共 values（CRD keep、server/gateway 基础、fast-sandbox/node-agent 关闭）
├── values/opensandbox-prod.yaml      # 生产：controller×2 + metrics、gateway×3 + 反亲和、server 1×(1C/2G req)
├── values/opensandbox-dev.yaml       # 小集群/开发：最小资源、gateway×1
└── manifests/
    ├── 00-namespace.yaml             # opensandbox-system + opensandbox
    ├── pool-python.yaml              # 热池 Pool（buffer 1..3、poolMin 1、poolMax 10）
    ├── pdb.yaml                      # server maxUnavailable=1；gateway minAvailable=2（prod）
    ├── networkpolicy.yaml            # 可选：server/gateway/sandbox execd 入站限制
    ├── servicemonitor.yaml           # 可选：Prometheus Operator（app-sandbox + controller metrics）
    └── smoke-test-job.yaml           # 可选：经 app-sandbox 的真实执行冒烟
```

- 上游 release 固定 `release-1.2.0`（`OPENSANDBOX_RELEASE` 可覆盖）；脚本从 `https://github.com/opensandbox-group/OpenSandbox.git` clone tag 并 `helm dependency build opensandbox`。
- `values/opensandbox.yaml` 关键：`base.crds.install=true/keep=true`；`opensandbox-server.server.replicaCount=1`（上游无通用多副本 HA）；`ingress-gateway.enabled=true`，`gatewayRouteMode=header`，`service.type=ClusterIP`；`opensandbox-controller` 默认 1 副本、metrics 关闭（prod overlay 打开）；`opensandbox-node-agent` 与 `fast-sandbox` 默认关闭。
- `prod` overlay：controller 2 副本 + metrics（端口 8080、HTTP）、gateway 3 副本（0.5C/0.5G req、2C/2G limit、反亲和）、server 1×(1C/2G req、4C/8G limit)。
- `dev` overlay：controller 50m/128Mi req、gateway 1 副本 100m/128Mi、server 250m/512Mi。

## 3. 安装步骤

```bash
# 0) 前置检查（只读；未设 API key 会报 FAIL）
export OPENSANDBOX_API_KEY=$(openssl rand -hex 32)   # 保存该值；app-sandbox 与 server 共用
bash deploy/k8s/40-sandbox/preflight.sh

# 1) 安装（默认 prod；小集群用 dev）
bash deploy/k8s/40-sandbox/install.sh --profile dev       # 或 --profile prod（默认）
# 仅渲染：bash deploy/k8s/40-sandbox/install.sh --dry-run
# 同时应用 NetworkPolicy / smoke：--with-policy --smoke
# 复用已有热池：--skip-pool

# 2) 安装脚本完成：
#   - 创建 opensandbox-system、opensandbox namespace
#   - 在两个 namespace 创建 opensandbox-api-key（key=api-key）
#   - checkout release + Chart 依赖 + helm upgrade --install --atomic --wait
#   - 等 opensandbox-server / opensandbox-controller-manager Available
#   - 校验 CRD pools.sandbox.opensandbox.io / batchsandboxes.sandbox.opensandbox.io
#   - prod：apply PDB；非 --skip-pool：apply pool-python；可选 policy/NetworkPolicy
```

> 必须在 `kubectl apply -k deploy/k8s` / app-sandbox 之前或之后尽快完成；app-sandbox 的 initContainer 会等 `opensandbox-server.opensandbox-system:80`。

## 4. 验证

```bash
kubectl -n opensandbox-system get deploy,pod,svc
kubectl -n opensandbox get pool,pod -o wide
kubectl -n opensandbox-system port-forward svc/opensandbox-server 8080:80 &
curl -fsS http://127.0.0.1:8080/health
kubectl -n mind-base port-forward svc/app-sandbox 8017:8017 &
curl -fsS http://127.0.0.1:8017/health && curl -fsS http://127.0.0.1:8017/ready

# 端到端（需 app-sandbox 已部署与 mindbase-env.APISIX_CONSUMER_KEY）
bash deploy/k8s/40-sandbox/install.sh --skip-pool --smoke
kubectl -n mind-base logs job/sandbox-smoke
```

期望：server/controller/gateway Ready；`Pool pool-python` Ready/Available；`opensandbox` namespace 有 sandbox Pod；smoke 成功（`exitCode=0`、stdout 含 `42`）。

## 5. 热池（Pool）与容量

`manifests/pool-python.yaml` 定义 `pool-python`：

- `bufferMin: 1`、`bufferMax: 3`、`poolMin: 1`、`poolMax: 10`；
- 镜像/init：`execd:release-1.2.0`、`task-executor:v0.1.0`、`code-interpreter:v1.1.0`；`execd` 版本必须与 server 的 `execd_image` 一致；
- sandbox 容器 resources requests 250m/256Mi、limits 2C/2Gi；`poolMax` 决定单集群最大并发 sandbox，需节点资源满足 `poolMax × 0.25C/0.25Gi`（加控制面）；
- app-sandbox 默认 `runtime.opensandbox.poolRef=pool-python`；留空才由 lifecycle 按 BatchSandbox 模板从镜像直建；
- app-sandbox 产物：当前 K8s 清单使用 MinIO artifact store（`SANDBOX__MINIO__BUCKET=sandbox-artifacts`）；`pool-python` 模板只挂 emptyDir，未提供持久 workspace 卷；跨运行保留需按 app-sandbox 的 `workspace.*` 配置接入 PVC（并确认与 OpenSandbox Pool/模板兼容），不能假定自动持久化。

容量调整：改 `pool-python.yaml` 的 `capacitySpec` 与 resources，或通过 `SANDBOX__...` 覆盖控制层；修改后 `kubectl apply -f deploy/k8s/40-sandbox/manifests/pool-python.yaml`。

## 6. 安全、监控与网络策略

- **API Key**：仅存在两个 namespace 的 Secret；不要写入浏览器/日志；轮换时更新两个 Secret 并重启 server 与 app-sandbox；
- **隔离**：默认 Linux 容器隔离，不是强多租户边界；生产评估 gVisor/Kata（上游 `secure_runtime`）、镜像白名单、egress sidecar；
- **NetworkPolicy**：`--with-policy` 或手工 apply `networkpolicy.yaml`：仅 `mind-base/app-sandbox` 可访问 server:80 与 gateway:28888；仅 gateway 访问 sandbox Pod 44772；策略仅 Ingress，DNS/API/registry 出站仍开放（egress 由 sidecar 管）；先核对实际 labels（`kubectl get pods --show-labels`）；
- **路由签名**：跨集群暴露时在 server 与 gateway 同时配置 `secureAccess.existingSecret`（含 `keys`/`active-key`，OSEP-0011）；默认 lifecycle/gateway 仅 ClusterIP；
- **监控**：apply `servicemonitor.yaml`（需 Prometheus Operator CRD；`kubectl -n mind-base apply -f deploy/k8s/40-sandbox/manifests/servicemonitor.yaml`）；prod values 开启 controller metrics（端口 8080 HTTP）；关键指标见 [deploy/k8s/40-sandbox/README.md](../../../deploy/k8s/40-sandbox/README.md)。

## 7. 升级、回滚与卸载

```bash
# 升级（先备份 values 与当前 release；CRD 带 keep，不随卸载删除）
OPENSANDBOX_RELEASE=release-1.2.0 bash deploy/k8s/40-sandbox/install.sh
helm history opensandbox -n opensandbox-system
helm rollback opensandbox <REVISION> -n opensandbox-system --wait

# 卸载（注意会删除 Pool/namespace 中资源；先确认无运行中沙箱）
bash deploy/k8s/40-sandbox/uninstall.sh           # 保留 CRD/Pool/namespace
bash deploy/k8s/40-sandbox/uninstall.sh --purge   # 彻底清理（含 CRD/Pool 等，先看脚本）
```

- 升级前确认 `execd`/`task-executor`/`code-interpreter` 与 server 兼容；跨大版本先看上游 release notes/HELM-DEPLOYMENT；
- server 为单副本，升级 Recreate 会短暂中断 API；controller/gateway 可滚动；
- 升级/回滚后重跑 `--skip-pool --smoke` 或手工 smoke Job；
- 卸载前先把 `app-sandbox` 关闭/注释并备份审计/包层元数据与 MinIO 产物。

## 8. 排障

| 现象 | 排查 |
|---|---|
| app-sandbox Init 卡住 | `opensandbox-server.opensandbox-system.svc.cluster.local:80` 不可达；检查 server Service/Deploy/PDB/NetworkPolicy |
| server 起不来（API key） | `opensandbox-api-key` 是否存在/值与 values 引用一致；helm 日志；Secret 键 `api-key` |
| Pool Pending | 节点 CPU/内存不足、sandbox 镜像拉取失败（registry 不可达/私有仓库凭据）、Pool CRD 未装；`kubectl -n opensandbox describe pod` |
| 创建成功但 execd 连不上 | gateway Service/`server.gateway.host`、`gatewayRouteMode=header`、NetworkPolicy、execd 端口 44772；看 gateway/server 日志 |
| app-sandbox 502/超时 | key 不一致、server 不可达、pool 满/限额；看 app-sandbox 日志与 OpenSandbox；`curl` lifecycle `/health` |
| smoke 失败 | sandbox Pod/execd 日志；execd 版本与 server 配置；Pool 容量；apikey；按 [deploy/k8s/40-sandbox/README.md](../../../deploy/k8s/40-sandbox/README.md) §10 |
| 升级后 CRD/API 不兼容 | 使用对应 release 的 Chart/CRD；查看 `helm history` 与上游 release notes；回滚 Helm release |
