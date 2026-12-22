# WSL 实验集群企业级部署指导（Mentor Playbook）

> **适用环境**：本机 Windows 的 WSL2 Ubuntu 26.04 中，由 libvirt 运行 3 台 Ubuntu 24.04 VM 的 kubeadm 集群（k8s-cp / k8s-worker1 / k8s-worker2）。基线采样时间：2026-12-21；代码基线：main @ 3444f77。
> **定位**：这是面向你当前这套 WSL 实验集群的“落地作战手册”，把通用手册里的步骤与当前环境的真实阻断项、决策点、验收证据串起来。通用说明仍以 [README](README.md)、[01-prerequisites](01-prerequisites.md)、[02-secrets-and-configmaps](02-secrets-and-configmaps.md)、[03-deploy-and-verify](03-deploy-and-verify.md)、[04-operations](04-operations.md)、[05-troubleshooting](05-troubleshooting.md) 为准；本文不重复所有组件细节，只强调你必须做对的部分。
> **配套只读预检**：[deploy/k8s/wsl-lab-preflight.sh](../../deploy/k8s/wsl-lab-preflight.sh)（不 apply、不写仓库、不打印任何密钥值）。

---

## 0. 导师先给结论（TL;DR）

1. **集群本身是通的，但它只是单宿主实验环境，不是生产高可用环境。** 3 个节点 Ready、CNI/存储/MetalLB 可用；但控制面单点、全部数据在 k8s-worker1 的 local-path 上、宿主机仅 16GB 内存且空闲内存约 0.5GB。请把它定位为 **Dev/集成/UAT 实验环境**，用来验证发布流程、备份恢复与功能验收，不要直接承载真实用户、真实支付或对外公网服务。
2. **直接执行 `bash deploy/k8s/bootstrap.sh` 不会得到可用上线版本**：清单渲染没问题，但当前环境同时存在若干会阻塞或严重降级验收的问题（见 §0.2）。必须先过 **Gate 0 环境隔离与制品冻结 → Gate 1 集群护栏 → Gate 2 数据层 → Gate 3 入口与身份 → Gate 4 端到端验收与可恢复性**。
3. **三个必须先解决的客观阻断**：
   - **AI 网关不可达**：当前 `.env` 的 `AI_GATEWAY__BASE_URL` 是公网 HTTP 地址；实测从 WSL 与 k8s-worker1 访问 18080 均超时，而一般公网访问正常。这意味着 AI 对话、embedding/向量化、rerank 都会失败。要么打通外部网关（建议 HTTPS + lab 专用 consumer key），要么在集群内启用 Higress。
   - **Docker Hub 上现有 `atoncooper/mind-base-frontend:latest` 不能用于本 K8s 拓扑**：实测镜像内 `.next` 的 API 前缀为空、仍把 API 重写到 `http://localhost:9080`（详见 §0.2 与 §4.4）。必须按 lab 入口地址重新构建前端镜像并固定版本。
   - **不能复用当前 `.env`**：它携带生产/共享域名（`SHARE_DOMAIN`）、沙箱支付宝凭据、缺 `APP_CLOUD_ATTEST_SECRET`/`EMAIL__FRONTEND_URL`、数据库密码仅 8–10 字符，且位于 drvfs（权限 777）。请在 WSL ext4 建独立 lab 工作区与独立密钥。
4. **WSL 生命周期是运维第一坑**：短命令退出后 WSL 发行版可能被回收，连带杀掉 3 台 VM；下次启动时 `k8s-vms.service` 才重新开机，集群需要约 2–4 分钟收敛。**部署/验收期间必须保持 WSL 常驻（例如单独开一个 Ubuntu 终端或后台 `sleep infinity`），并把“等待集群收敛”做成硬门禁。**
5. **建议首轮只部署最小 overlay（不含沙箱）**，并先装 metrics-server；完整监控栈、沙箱、全量 HA 在这个 16GB 宿主机上不现实，列入 backlog。

### 0.1 当前实测基线（2026-12-21）

| 项 | 实测 | 对部署的意义 |
|---|---|---|
| Windows 宿主 | 15.2GiB RAM，集群运行时 Windows 空闲约 0.4–0.5GiB；Ryzen 7 7735H 8C/16T | 内存余量极薄；不要再起 Docker Desktop、重型 IDE/浏览器标签或完整 Prometheus 栈 |
| WSL | Ubuntu 26.04.1，systemd；`.wslconfig`：`memory=12GB`、`nestedVirtualization=true`、`vmIdleTimeout=86400000` | vmIdleTimeout 未能阻止实验中观察到发行版重起；保持常驻最可靠 |
| VM | k8s-cp 2C/3GB/60GB；k8s-worker1 2C/4GB/120GB；k8s-worker2 2C/3GB/60GB；Ubuntu 24.04.5，containerd 2.2.1 | k8s-worker1 是唯一数据节点；allocatable 内存 cp 2.74GiB / worker1 3.73GiB / worker2 2.74GiB |
| Kubernetes | kubeadm v1.37.4（高于清单最低要求 1.28）；3 节点 Ready；所有节点无污点（control-plane 可调度） | lab 妥协：生产必须给 control-plane 加回污点并使用独立 worker |
| CNI | Flannel v0.28.11（vxlan），Pod CIDR 10.244.0.0/16；**没有 NetworkPolicy 执行器** | NetworkPolicy YAML 在此集群只是对象、不会生效；不要制造“已隔离”的假象（见 §5.4） |
| 存储 | 仅默认 SC `local-path`（v0.0.30）：reclaimPolicy=Delete、WaitForFirstConsumer、不可扩容；卷目录 `/opt/local-path-provisioner`；teardown 是 `rm -rf` | 6 个 PVC 合计 75Gi；删除 PVC=丢数据；无快照；节点绑定不可漂移；必须有集群外备份 |
| MetalLB | v0.14.9；`lab-pool` 192.168.123.240–250，L2；仓库自带 `deploy/k8s/metallb.yaml` 是 172.31.47.200–210 的 AWS 示例 | 不要 apply 仓库的 metallb.yaml；入口 VIP 只在 WSL/VM 子网内，Windows 不能直达 |
| 可观测性 | metrics-server 未安装；无 Prometheus/Grafana/日志采集 | app-cloud HPA 不会工作；需先装 metrics-server；日志/审计默认会丢 |
| 入口/管理台 | 无 Ingress Controller；入口是 OpenResty Service `nginx`（LoadBalancer）；frontend-admin 不在 K8s 清单中 | 生产按项目设计保留 OpenResty 边缘即可，不必强加 Ingress；管理台按内网方式单独解决 |
| 仓库状态 | 当前分支 main @ 3444f77；工作区干净；`.env` 存在但被 gitignore；`.env.k8s` 不存在；`mind-base` namespace 不存在 | 首次部署；尚未写入任何 MindBase 资源或 PVC |
| 镜像供给 | Docker Hub 直连不通；VM containerd 通过 `/etc/containerd/certs.d` 走 docker.1panel.live → docker.m.daocloud.io → docker.1ms.run；first-party 镜像在镜像站可解析 | 所有节点拉镜像依赖镜像站；新增 tag 时要验证镜像站可拉到；私仓需另配 certs.d 与 imagePullSecrets |

> 说明：本次只读核查没有创建 `mind-base` 命名空间或任何工作负载；为确认前端镜像内容，把 `atoncooper/mind-base-frontend:latest` 拉取到了 k8s-worker2 的本地镜像缓存并解包检查（不影响集群对象）。

### 0.2 必须先处理的发现（带证据）

| # | 级别 | 发现与证据 | 影响 | 处理（见章节） |
|---|---|---|---|---|
| F1 | **阻断（AI）** | `AI_GATEWAY__BASE_URL` 为公网明文 HTTP；WSL 与 worker1 访问其 `/v1/models` 均超时；WSL/VM 访问 baidu 正常。 | 对话、embedding/向量化、rerank、OCR 等全部依赖网关的功能失败；consumer key 还可能明文过网。 | §8.1：排查/修复外部网关（HTTPS、lab 独立 key）或启用集群内 Higress |
| F2 | **阻断（前端）** | 实测 `mind-base-frontend:latest`（index digest 6b27de66…）：客户端编译产物里 API 前缀为空；routes-manifest 将 `/minio-proxy` 指到 `http://localhost`、API 兜底 rewrite 指到 `http://localhost:9080`；仓库 CI `docker-build.yml` 未传任何 build-arg，Dockerfile 默认全空。 | 浏览器会请求裸路径 `/auth/...`、`/notes` 等；OpenResty 已移除裸 API 路由，返回 Next 404；SSR/同源代理也会访问 `localhost:9080` 失败。 | §4.4：按 lab 入口重新构建前端并固定新 tag/digest；不能直接用现成 `:latest` |
| F3 | **高危（环境混用）** | 当前 `.env` 含生产域名 `SHARE_DOMAIN=minbase.top`、`NEXT_PUBLIC_API_URL=https://localhost`、支付宝沙箱凭据、Resend 测试发件人；且缺 `EMAIL__FRONTEND_URL`、`APP_CLOUD_ATTEST_SECRET`、`MINIO_EVENT_TOKEN`。 | 分享/邮件/回调可能指向现有环境；lab 会用共享凭据；缺 attest 会让 2 副本 app-cloud 的公开分享 attest 随机失败；密码重置链接指向 localhost。 | §4.2–4.3：WSL ext4 独立 lab 工作区 + 独立 `.env.lab` + 独立主密钥/密钥轮换；移除支付宝凭据 |
| F4 | **高危（密钥弱/权限）** | 当前 MySQL/PAY_MYSQL/Mongo/Redis/Pay 密码仅 8–10 字符，MinIO secret 11；`.env`、`secrets/` 在 drvfs 上为 777；部署前数据库尚未初始化。 | 弱口令可被离线/内网爆破；drvfs 上 chmod 不生效；与生产共享密钥会扩大爆炸半径。 | §4.2–4.3：首次写库前轮换为 ≥24 字节随机值并同步 DSN；密钥放 ext4 并 600/700 |
| F5 | **高危（容量）** | 宿主机 15.2GiB RAM，空闲约 0.5GiB；VMs 分配约 9.4GiB。最小清单 requests 合计 2,050m CPU / 4,928Mi（limits 12,250m / 18,432Mi）；数据层独占 worker1 的 850m / 2,432Mi（其 allocatable 内存的 64%）；PostgreSQL 单容器 limit=4Gi > worker1 整机 allocatable 3.73GiB。 | 叠加应用后可能触发节点内存压力/OOM；Postgres 突发可拖垮数据节点；kube-system 与 HPA 扩容无余量。 | §5.3：只上 minimal；评估下调 Postgres limit；不要加沙箱/重型监控；关注 worker1 内存与 eviction |
| F6 | **运维硬缺口** | 仓库不内置备份/监控/NetworkPolicy/cert-manager；数据层全为单副本；app-ts/app-user/app-pay/app-admin 等单副本；日志与 app-admin 资金审计在 emptyDir；Flannel 不执行 NetworkPolicy；metrics-server 缺失。 | 误删 PVC 即丢库；Pod 重建即丢日志/审计；节点故障全站不可用；HPA 失效；NetworkPolicy 形同虚设。 | §5、§9：备份+恢复演练、metrics-server、外部日志/审计、接受 lab 无 HA 的边界 |
| F7 | **WSL 运维陷阱** | 短 `wsl.exe` 命令退出可能使发行版停止并杀掉 VM；重启后 `k8s-vms.service` 重新拉起，CNI/CoreDNS/MetalLB 约 2–4 分钟收敛；期间出现 6443 refused/timeout、Flannel/CoreDNS/MetalLB 短暂异常。 | 在收敛窗口执行 bootstrap/验收会得到误报失败，甚至写到一半。 | §4.1：WSL 常驻 + wait gate；任何部署/验收前先过 preflight |
| F8 | **运维陷阱（容易被忽略）** | 文档称数据节点可选加污点 `dedicated=database:NoSchedule`；但 local-path `helperPod` 只容忍 `node.kubernetes.io/disk-pressure`，不容忍该污点。 | 首次部署时若给 worker1 加该污点，local-path 无法创建 helper Pod，6 个 PVC 全部无法供给；或后续新 PVC 卡住。 | §5.3：本 lab 不要给数据节点加该污点（preflight 会 FAIL）；确需隔离先给 local-path-config 的 helperPod 增加 toleration |

---

## 1. “企业标准”对本 lab 意味着什么

企业标准不是把 3 台嵌套 VM 说成生产；而是：**每个阶段都有门禁与证据、每个变更可回滚、每个数据有备份、每个凭据最小权限且可轮换、每项上线功能都经过验证。**

| 维度 | 本 lab 的现实 | 真正的企业上线要求（目标态） |
|---|---|---|
| 高可用 | 单宿主机、单 control-plane、单 worker 承载全部数据；单副本应用 | 跨故障域 ≥3 控制面、多 worker、托管/Operator 数据库 HA、入口 LB 多副本、PDB/反亲和/容量冗余 |
| 网络与隔离 | libvirt NAT；VM 仅 WSL 可达；Flannel 不执行 NetworkPolicy；内网多数明文 | 策略型 CNI（Cilium/Calico）默认拒绝 + 最小放行；分段；TLS/mTLS 或服务网格；WAF/DDoS；堡垒机/审计 |
| 身份与密钥 | 管理员 kubeconfig；Secret 以 env 注入；本地文件保存密钥 | 最小权限 RBAC/SSO、break-glass；Vault/ESO/Sealed Secrets；Secret 加密存储、定期轮换、短期凭据；私有镜像仓库 + 签名/扫描/SBOM |
| 交付与版本 | 手动 bootstrap；清单大量 `:latest` | CI 从目标 commit 构建不可变版本（digest 固定）；GitOps/Argo CD；环境隔离（dev/staging/prod）；渐进发布与自动化回滚 |
| 可观测与审计 | 仅 metrics-server；日志/审计 emptyDir | 集中指标/日志/追踪、SLO 告警、值班与升级、审计日志集中留存（≥合规期限）、日志脱敏 |
| 数据保护 | local-path，无快照，无备份脚本 | 自动备份 + 异地/加密 + 定期恢复演练；明确 RPO/RTO；PV 快照/复制；DR 切换演练 |
| 变更与治理 | 单人 lab | 变更评审/发布单、迁移评审、回滚演练、基线加固、漏洞管理、供应商与许可合规 |

> **建议**：本项目在这套 WSL lab 上完成 Gate 0–4，拿到可复现的发布/验收/恢复证据；真实上线迁到托管 K8s（或至少独立的生产 Linux 集群 + 托管数据库/对象存储/负载均衡 + 正式证书 + 监控/日志/备份）。不要在这台 16GB 机器上直接接公网或开启真实支付宝。

---

## 2. 目标架构与关键决策

```text
Windows 浏览器
   │  https://mindbase:8443  （Windows hosts: 127.0.0.1 mindbase；WSL kubectl port-forward）
   ▼
WSL Ubuntu ── libvirt NAT 192.168.123.0/24 ──────────────────────────────────────┐
   │   (入口在 lab 内是 MetalLB VIP 192.168.123.24x；Windows 无路由，不能直连)     │
   ▼                                                                             │
OpenResty Service nginx :443 ──► frontend:3000 / APISIX:9080 / MinIO:9000 / HLS   │
APISIX ──► app-ts / app-user / app-cloud / app-content /                    │
           app-pay / app-sandbox(本 lab 禁用)                                     │
app-ts ──► AI 网关（外部 HTTPS 或集群内 Higress） / app-cloud / app-user / MCP     │
app-cloud / app-user ──► MySQL / Mongo / Redis / PostgreSQL(pgvector) / MinIO     │
数据层（6 StatefulSet）全部固定在 k8s-worker1，local-path 卷 /opt/...             │
```

| 决策 | 本 lab 选择 | 理由 / 注意 |
|---|---|---|
| 部署形态 | `deploy/k8s-overlays/minimal`，不启用沙箱 | 生产环境 K8s base 默认含 app-sandbox 但需另外安装 OpenSandbox 运行时；lab 内存不足。启用需先安装运行时并分配额外 CPU/内存，列入后续独立 Gate |
| AI 网关 | 优先修复外部网关（HTTPS）；否则集群内 Higress | 当前外部网关不可达；集群内 Higress 可落地但需 provider key、路由、console 配置与 5Gi PVC/额外内存；详见 §8.1 |
| 入口 | 保留 OpenResty Service `nginx` + MetalLB；lab 从 Windows 走 WSL 端口转发 + hosts | 项目架构无 Ingress，OpenResty 已是边缘；生产可换云 LB，不必强加 Ingress Controller。Windows 不能路由 192.168.123.0/24 |
| 镜像来源 | lab 首次打通可用受控的 pinned 镜像；前端**必须**重建；其余记录 digest | 生产必须从目标 commit 在 CI 构建不可变镜像；`:latest` 不可作为发布依据。Docker Hub 直连不可用，依赖镜像站/私仓 |
| 数据层 | 单副本 + local-path + worker1；接受 lab 无 HA | 3 台 VM 无力支撑生产 HA；数据保护依赖逻辑备份/恢复演练，不宣称 snapshot/HA |
| 环境与密钥 | WSL ext4 独立 lab 工作区；独立 `.env.lab`、独立主密钥、独立 dev 证书；不复用生产 `.env` | 避免生产凭据/域名/支付/主密钥进入 lab；drvfs 权限 777 不适合作为密钥家目录 |
| 访问入口 | 浏览器 `https://mindbase:8443`；管理台本机 dev server + 8016 转发 | 不要用 `https://localhost:8443`：前端 `localGatewayOrigin()` 会把 localhost 非标准端口折算成 `https://localhost`（丢端口）。用证书 SAN 已含的 `mindbase` 主机名可走同源逻辑 |
| 支付/邮件 | lab 移除支付宝凭据；邮件先用 Resend 测试发件人/自有账号，生产改已验证域名 | K8s 清单不读取 `ALIPAY_ENABLED`；仅删/改该变量不能禁用渠道，必须移除 ALIPAY 凭据或显式沙箱网关并确认；无用户账号种子，必须配 Resend 或 Google 才能登录 |
| 部署方式 | lab 用 kustomize + bootstrap.sh；生产目标 GitOps | GitOps/Secret 管理/CI 供应链是生产准入门槛，不在本次 lab 首轮实现 |

---

## 3. Gate 流程总览

| Gate | 目标 | 退出门禁（必须有证据） |
|---|---|---|
| **G0 冻结与隔离** | 版本/环境/凭据/镜像前置 | 独立 lab 工作区与 `.env.lab` 就绪；关键密钥随机生成并备份；AI 网关、登录渠道、前端镜像、lab 入口域名有决定 |
| **G1 集群护栏** | 集群健康、容量、存储、观测底座 | 节点/CNI/CoreDNS/MetalLB Ready；metrics-server 可用；数据节点唯一且未加错误污点；preflight 无 FAIL（或明确接受的 WARN 记录） |
| **G2 数据层与工作负载** | 按最小 overlay 部署 | 6 StatefulSet 1/1、10 Deployment 就绪；PVC Bound；关键组件健康检查通过；入口 VIP 已分配 |
| **G3 入口、身份与 AI** | 用户可访问、可登录、AI 可用 | 前端重建镜像生效；浏览器经 `https://mindbase:8443` 可用；用户可注册/登录（或 Google）；管理台首登改密；AI 网关真实调用成功 |
| **G4 验收与可恢复** | 业务验收 + 备份/恢复 + 观测 | [verification.md](../deploy/verification.md) 全部适用项通过；至少一次备份与恢复验证；监控/告警/日志方案确定并接受剩余缺口 |
| **G5 生产晋升（不在本 lab 完成）** | 迁往真实生产环境 | 完成 §9.4 的 HA、网络、密钥、GitOps、DR、安全与合规清单 |

---

## 4. Gate 0 — 冻结、隔离与准备（不写集群）

### 4.1 保持 WSL 常驻并等待集群收敛（第一步）

在 Windows 上单独打开一个 Ubuntu 终端并保持不关，或后台运行常驻进程（可放进 Windows 计划任务“登录时启动”）：

```powershell
wsl.exe -d Ubuntu -- sleep infinity
```

在另一个 WSL 终端进入仓库并等待集群收敛。以下函数可存入 `~/.bashrc` 或直接粘贴：

```bash
wait_mindbase_cluster() {
  for i in $(seq 1 60); do
    total=$(kubectl get nodes --no-headers 2>/dev/null | grep -c . || true)
    ready=$(kubectl get nodes --no-headers 2>/dev/null | awk '$2=="Ready"{n++} END{print n+0}')
    if [ "$total" -ge 3 ] && [ "$ready" = "$total" ]; then
      kubectl -n kube-flannel rollout status ds/kube-flannel-ds --timeout=120s && \
      kubectl -n kube-system rollout status deploy/coredns --timeout=120s && \
      kubectl -n metallb-system rollout status deploy/controller --timeout=120s && \
      kubectl -n metallb-system rollout status ds/speaker --timeout=120s && \
      kubectl -n local-path-storage rollout status deploy/local-path-provisioner --timeout=120s && \
      { echo "cluster ready"; return 0; }
    fi
    sleep 5
  done
  echo "cluster not ready after 300s" >&2
  return 1
}
wait_mindbase_cluster
```

要点：
- 所有集群命令在 **WSL Ubuntu** 中执行；Windows 的 `kubectl` 没有当前 context。
- 冷启动后出现 `6443 refused/timeout`、Flannel/CoreDNS/MetalLB 短暂异常是收敛过程，**先等门禁通过**，不要急着 bootstrap。
- 迁移/部署期间不要执行 `wsl --shutdown` 或手动重启 VM；必须重启时，从 §4.1/§5 重新做健康门禁。

### 4.2 建立独立的 lab 工作区（WSL ext4）

不要把生产 `.env`、生产主密钥、生产正式证书拿到 lab；也不要让 bootstrap 在 `/mnt/d`（drvfs）上读写你的密钥。推荐在 WSL ext4 建一个干净克隆：

```bash
# 以下在 WSL Ubuntu 中
git clone /mnt/d/code/app/MindBase "$HOME/mindbase-lab"
cd "$HOME/mindbase-lab"
git log -1 --oneline        # 记录基线 commit；期望 3444f77 或你选定的发布 commit

mkdir -p secrets app-pay
chmod 700 secrets
# 复制现有的开发证书与 truststore（仅 lab；不要复制生产正式证书/私钥）
cp -a /mnt/d/code/app/MindBase/secrets/certs secrets/
cp -a /mnt/d/code/app/MindBase/app-pay/certs app-pay/certs
chmod -R go-rwx secrets/certs app-pay/certs
# 生成/确认 lab 专用的主密钥（全新 lab 数据，不复用生产主密钥）
umask 077
[ -s secrets/api_key_encryption_key ] || openssl rand -base64 32 > secrets/api_key_encryption_key
chmod 600 secrets/api_key_encryption_key
```

说明：
- 当前仓库的证书是 **dev CA**（自签 Root CA，SAN 覆盖 `mindbase`、`localhost`、服务名与 `minbase.top` 等，有效期至 2029-03）。lab 先沿用即可；**它不是生产证书**。生产入口要换正式证书；如 lab 需要真正隔离的 PKI，可在有 Docker 或 openssl+keytool 的环境重签一套，或后续接 cert-manager。
- **主密钥**用于加密用户 API Key、云盘分享提取码等：丢失/更换会令已有密文不可恢复；生产必须离线备份、绝不入 Git；不要与生产共用。若日后要把生产数据迁入 lab，应使用与那份数据对应的主密钥，而不是这里新生成的。
- 复制证书时保留 `dev-ca.key` 在 lab 工作区；所有密钥文件 600，目录 700。Windows D: 盘上的原 `.env`、原 `secrets/` 从此与 lab 部署无关。

备份（加密后放集群外；不要放 Git、OneDrive 或聊天工具）：

```bash
cd "$HOME/mindbase-lab"
# 例：gpg 对称加密（提示输入强口令；口令另存密码管理器）
tar -czf - .env.lab .env.k8s secrets app-pay/certs 2>/dev/null | \
  gpg --symmetric --cipher-algo AES256 -o "$HOME/mindbase-secrets-$(date +%F).tar.gz.gpg"
```

（首次备份在 `.env.lab` 生成后做；首次部署后把 `.env.k8s` 也纳入备份。）

### 4.3 生成 lab 专用 `.env.lab`

原则：**不要复制生产 `.env`**；从模板重新生成全部随机密钥，再手工填外部凭据与 lab 地址。运行以下脚本会在当前目录写 `.env.lab`（600），不修改原 `.env`：

```bash
cd "$HOME/mindbase-lab"
python3 - <<'PY'
import re, secrets, pathlib
root = pathlib.Path.cwd()
example = (root / ".env.example").read_text(encoding="utf-8")
tok = lambda n=24: secrets.token_hex(n)
mysql_pw, mongo_pw, redis_pw, pg_pw, pay_pw = (tok() for _ in range(5))
vals = {
  "APISIX_CONSUMER_KEY": tok(32), "APISIX_MCP_KEY": tok(32),
  "APISIX_SANDBOX_KEY": tok(32), "CONTENT_MCP_SERVICE_KEY": tok(32),
  "MCP_KEY_VERIFY_KEY": tok(32),
  "AI_GATEWAY__API_KEY": tok(32),              # 稍后设为 lab 网关 consumer "mindbase-backend" 的 key，两边一致
  "PAY_READONLY_KEY": tok(24), "PAY_OPS_KEY": tok(24), "PAY_INTERNAL_KEY": tok(24),
  "PURGE_TOKEN": tok(24),
  "MYSQL_PASSWORD": mysql_pw, "MYSQL_ROOT_PASSWORD": tok(24),
  "RDBMS__URL": f"mysql+aiomysql://mind_base:{mysql_pw}@mysql:3306/mind_base",
  "REDIS_PASSWORD": redis_pw, "REDIS__URL": f"redis://:{redis_pw}@redis:6379/0",
  "POSTGRES__PASSWORD": pg_pw,
  "PAY_MYSQL_PASSWORD": pay_pw, "PAY_MYSQL_ROOT_PASSWORD": tok(24),
  "MONGO_PASSWORD": mongo_pw,
  "MONGO__URI": f"mongodb://admin:{mongo_pw}@mongo:27017/?authSource=admin",
  "MINIO_ACCESS_KEY": "mindbaselab" + secrets.token_hex(3),
  "MINIO_SECRET_KEY": tok(24),
  "SANDBOX_ADMIN_TOKEN": tok(24), "OPENSANDBOX_API_KEY": tok(32),
  "APP_CLOUD_ADMIN_REVIEW_TOKEN": tok(24), "APP_CLOUD_ATTEST_SECRET": tok(32),
  "MINIO_EVENT_TOKEN": tok(24), "CONTENT_MCP_AUTH_TOKEN": tok(24),
  "APPADMIN__SEED__PASSWORD": "Aa1!" + secrets.token_urlsafe(18),
}
text = example
for k, v in vals.items():
    text, n = re.subn(rf"^{re.escape(k)}=.*$", f"{k}={v}", text, flags=re.M)
    if n != 1:
        raise SystemExit(f".env.example 缺少 {k}（匹配 {n} 次）")
# lab 覆盖项：上线前按实际值修改
extra = {
  "SHARE_DOMAIN": "mindbase:8443",
  "EMAIL__FRONTEND_URL": "https://mindbase:8443",
  "EMAIL__FROM_EMAIL": "onboarding@resend.dev",  # 测试发件人；生产替换为已验证域名发件人
  "AI_GATEWAY__BASE_URL": "https://REPLACE-WITH-REACHABLE-GATEWAY/v1",
}
for k, v in extra.items():
    if re.search(rf"^{re.escape(k)}=", text, re.M):
        text = re.sub(rf"^{re.escape(k)}=.*$", f"{k}={v}", text, flags=re.M)
    else:
        text += f"\n{k}={v}\n"
# lab 不启用支付宝：K8s 清单不读 ALIPAY_ENABLED；删掉凭据才能真正让渠道不可用
for k in ["ALIPAY_APP_ID", "ALIPAY_APP_PRIVATE_KEY", "ALIPAY_PLATFORM_PUBLIC_KEY",
          "ALIPAY_APP_PUBLIC_KEY", "ALIPAY_GATEWAY_URL", "ALIPAY_NOTIFY_URL", "ALIPAY_ENABLED"]:
    text = re.sub(rf"^{re.escape(k)}=.*\n?", "", text, flags=re.M)
out = root / ".env.lab"
out.write_text(text, encoding="utf-8")
out.chmod(0o600)
print("已写入 .env.lab（600）。")
print("还需手工填写：AI_GATEWAY__BASE_URL（当前为占位符，preflight 会失败）、AI_GATEWAY__API_KEY（与网关 consumer 对齐）、EMAIL__API_KEY（或 Google 四项）。")
print("读取初始管理密码：grep '^APPADMIN__SEED__PASSWORD=' .env.lab  （不要贴到聊天/工单）")
PY
```

随后手工设置外部凭据（用编辑器改 `.env.lab`，别把值回显到屏幕录制/聊天）：

| 键 | lab 取值 | 说明 |
|---|---|---|
| `AI_GATEWAY__BASE_URL` | 可达网关的 `https://…/v1`；或集群内 `http://higress:8080/v1` | 必须在 Gate 0 决定；否则 AI 功能失败 |
| `AI_GATEWAY__API_KEY` | 网关 consumer `mindbase-backend` 的 key | 与上面生成的随机值保持一致（在网关侧配置）；**不是**模型供应商 API Key |
| `EMAIL__API_KEY` | Resend API key（lab 可新建或临时复用现有 key，并记录共享范围） | 没有它且没有 Google OAuth 时，全新实例无法注册/登录 |
| `EMAIL__FROM_EMAIL` | lab 先用 `onboarding@resend.dev` 发到 Resend 账号自己的邮箱 | 生产必须改为已验证域名发件人（SPF/DKIM） |
| `EMAIL__FRONTEND_URL` | `https://mindbase:8443` | 密码重置链接的前端基址 |
| `SHARE_DOMAIN` | `mindbase:8443` | 仅本机 hosts 可用；如果要让局域网其他设备访问，改用真实可解析 lab 域名（并重签证书/重建前端） |
| `GOOGLE_*`（可选） | `GOOGLE__ENABLED=true`、`GOOGLE__CLIENT_ID`、`GOOGLE__CLIENT_SECRET`、`GOOGLE__REDIRECT_URI=https://mindbase:8443/oauth/google/callback` | 与 Google Console 完全一致；不使用就不填 |

**关键提醒**：
- 轮换数据库密码后，`RDBMS__URL`、`MONGO__URI`、`REDIS__URL` 必须同步。上脚本已用同一随机值重建 DSN；若你手工再改密码，务必同步 DSN（URL 编码），并用 preflight 验证。
- **支付宝**：不要试图仅靠 `ALIPAY_ENABLED=false` 关闭；K8s 的 app-pay 使用 `--spring.profiles.active=docker`，其 `alipay.enabled` 默认为 true，缺失 APP_ID/密钥时渠道不可用。删除三个 ALIPAY 凭据键才会真正不可用；如需测试支付，显式设置沙箱网关并取得审批，同时确认回调地址不会指向生产。
- 密钥强度：脚本生成 ≥48 hex / 32 字节随机值；管理员初始密码满足强口令。记录初始管理密码到密码管理器；首次登录后修改。
- 不要把生成的值打印到聊天、提交 Git 或放到共享目录。bootstrap.sh 会把整个 `.env.lab` 转成 `.env.k8s` 并写入 Secret；已把 lab 环境与生产分开。

### 4.4 制品与镜像策略（含前端重建）

**为什么不能直接用现有前端镜像**：实测 `atoncooper/mind-base-frontend:latest`（2026-12-21，index digest `sha256:6b27de6601cb196bdcf75e8f54b26a9e86d4893429f1319340055094dd24eb2b`）解包后：
- `/app/.next/routes-manifest.json`：`/minio-proxy/:path* → http://localhost/minio-proxy/:path*`、`/notes → http://localhost:9080/notes`、fallback → `http://localhost:9080/:path*`（dev 模式；生产应为 `NEXT_PUBLIC_API_URL` 非空，仅保留 minio 代理且指向 `http://nginx:80`）。
- 客户端 bundle 中仅在两个媒体路径判断里出现 `/mindbase/api/v1`，未编译进 API 前缀值（前缀为空）；而 OpenResty 已删除裸 API 路由（[locations.conf](../../openresty/locations.conf) 开头说明）。
- 仓库 CI [.github/workflows/docker-build.yml](../../.github/workflows/docker-build.yml) 构建前端时没有传任何 `build-args`；[frontendv2/Dockerfile](../../frontendv2/Dockerfile) 默认全空。

因此：**重建前端镜像**。需要一个能运行 Docker 的环境（WSL 当前无 docker；可启动 Docker Desktop 并开启 WSL Integration，或在有 Docker 的构建机/CI 上做；Windows Docker Desktop 当前未启动）：

```bash
# 在 lab 工作区根目录（具备 docker CLI 的 shell）
docker build -t atoncooper/mind-base-frontend:lab-20261221 \
  --build-arg NEXT_PUBLIC_API_URL=https://mindbase:8443 \
  --build-arg NEXT_PUBLIC_API_PREFIX=/mindbase/api/v1 \
  --build-arg NEXT_PUBLIC_APISIX_HOST=nginx:80 \
  --build-arg MINIO_PROXY_DEST=http://nginx:80 \
  frontendv2
```

> 换 lab 访问地址时必须同时改 `NEXT_PUBLIC_API_URL` 并重建；它是构建期变量，不是运行时 Secret 能改的。`NEXT_PUBLIC_API_PREFIX` 必须为 `/mindbase/api/v1`。

把新镜像送到集群可拉取的位置并固定版本（推荐顺序）：
1. **私有/团队 registry（生产推荐）**：推送不可变 tag+digest；在 VM containerd 配 certs.d 与凭据，并在命名空间配置 imagePullSecrets。若用公网 Docker Hub 镜像站：把新 tag 推到同一 repo（例如 `atoncooper/mind-base-frontend:lab-20261221`）；先确认镜像站能拉到，再部署。在 lab 工作区 `deploy/k8s/30-apps/frontend.yaml` 或 `deploy/k8s/kustomization.yaml` 的 `images:` 中把 frontend 指到新 tag/digest，并保留可回滚的旧 digest 记录。
2. **本地导入（无 registry 时的备选）**：构建机 `docker save` → scp 到三台 VM → `sudo ctr -n k8s.io images import`；同时把 frontend 的 `imagePullPolicy` 改为 `IfNotPresent` 并在清单里使用唯一本地 tag。此方式不利团队复现，生产不推荐。

**其他 first-party 镜像**：当前多数为 `:latest`/Always；apisix 为 `:latest`+IfNotPresent（最危险组合）。建议在 Gate 2 前至少把所有 first-party 镜像固定在本次验收的 digest/tag，并把基础镜像（mysql:8.4、mongo:7、redis:7-alpine、pgvector:pg17、openresty…、busybox:1.36）记录版本；生产必须从目标 commit 在 CI 重建。不要把“镜像站 latest 可拉”当作发布版本依据。
- 快速查看当前标签/可解析性：从 WSL 执行 `curl -sI https://docker.1panel.live/v2/atoncooper/mind-base-app-ts/manifests/latest | head -n 3`（200 表示镜像站可见）；附录 B 给出本次读到的 first-party digest 快照。
- 备注：Docker Hub 正式 API/直接拉取在 VMs 中被阻断，containerd 依赖 `docker.1panel.live` 等镜像站；镜像站对新建 tag 可能有缓存延迟，推送后先在一台 VM 上实测 `sudo crictl pull <image>` 再 apply。

### 4.5 Gate 0 出口清单

- [ ] WSL 常驻已启动，wait_mindbase_cluster 通过
- [ ] 独立 `~/mindbase-lab` ext4 工作区已创建；原 `.env`/生产密钥未被修改或复制进 lab 密钥
- [ ] `.env.lab` 已生成、权限 600；所有 lab 密钥为随机强值；外部凭据（网关/邮件/Google）已定
- [ ] 新主密钥 `secrets/api_key_encryption_key` 已离线备份
- [ ] 前端镜像重建计划/实际新镜像 digest 已确定；lab 访问域名与证书 SAN 对齐（本手册用 `mindbase:8443`）
- [ ] 变更记录：commit、镜像清单、负责人、回滚镜像、备份位置

---

## 5. Gate 1 — 集群护栏（部署前）

### 5.1 先跑只读预检

```bash
cd "$HOME/mindbase-lab"
bash deploy/k8s/wsl-lab-preflight.sh --env-file .env.lab --database-node k8s-worker1
```

脚本会检查：WSL context、节点/CNI/CoreDNS/MetalLB/local-path 健康、metrics-server、StorageClass、数据节点标签与污点、容量、最小 overlay 渲染、必需密钥与隔离风险、DSN 一致性、AI 网关可达性、证书与主密钥、入口证书 SAN。**任何 FAIL 先清零**；WARN 需逐条记录接受原因（例如“lab 用 HTTP 网关”不接受上线，只可临时调试）。

对当前 `.env` 的对照结果（仅作基线演示，不作为 lab 配置）：PASS 22 / WARN 10 / FAIL 4（metrics-server 缺失、APP_CLOUD_ATTEST_SECRET 缺失、AI 网关不可达）。这正是不能直接 deploy 的原因。

### 5.2 安装 metrics-server（让 HPA/`kubectl top` 工作）

实验证明 VMs 可访问 GitHub 与 registry.k8s.io；从 WSL 执行（如 WSL 无外网代理导致 GitHub 不可达，可先在 VM 或浏览器下载 YAML 再 `kubectl apply -f`）：

```bash
kubectl apply -f https://github.com/kubernetes-sigs/metrics-server/releases/latest/download/components.yaml
kubectl -n kube-system patch deploy metrics-server --type=json \
  -p '[{"op":"add","path":"/spec/template/spec/containers/0/args/-","value":"--kubelet-insecure-tls"}]'
kubectl -n kube-system rollout status deploy/metrics-server --timeout=180s
kubectl top nodes
kubectl get apiservice v1beta1.metrics.k8s.io
```

- `--kubelet-insecure-tls` 仅用于 lab（kubeadm 自签 kubelet 证书）；生产应配置正确的 kubelet CA/证书。
- 装完后等待约 30–60 秒，kubectl top nodes 才有数据；app-cloud HPA 才会从 `unknown` 变为有指标。
- metrics-server 很小；不要在 16GB 主机上顺手安装完整 kube-prometheus-stack（额外 2–4GiB 内存，会压垮宿主机/VM）。监控分阶段：先 metrics-server；告警/日志按 §9.2 采用轻量或外部方案。

### 5.3 容量、数据节点与存储检查

- **调度**：本 lab 的 k8s-cp 与 worker1 都未加污点，k8s-cp 可调度（README 已说明是为容量妥协）。不加数据节点污点的原因见 F8；preflight 会检查。数据节点唯一 label 必须是 `mindbase.io/database=true` 且只在 k8s-worker1。
- **请求量**（minimal）：2,050m CPU / 4,928Mi requests，占集群 allocatable（6 CPU/9.21GiB）约 34%/52%；加上 kube-system 约 3,200m / 5,318Mi。聚合可放下，但 worker1 数据层已占 2,432Mi/3.73GiB（64%），应用 Pod 若落到 worker1 会很快吃满；HPA 扩容空间有限。
- **Postgres limit 4Gi** 大于 worker1 整机 allocatable（3.73GiB）：强烈建议在 lab overlay 里把 Postgres memory limit 降到 2Gi（仍高于请求 1Gi），避免突发时整节点 OOM。示例（把 patch 加到 lab 工作区的 `deploy/k8s-overlays/minimal/kustomization.yaml`；改完重新渲染确认）：

```yaml
  - target:
      group: apps
      version: v1
      kind: StatefulSet
      name: postgres
    patch: |-
      - op: replace
        path: /spec/template/spec/containers/0/resources/limits/memory
        value: 2Gi
```

  （这是可选的 lab 调优，不是上游清单缺陷的完整修复；提交前用 kubectl kustomize 验证。）
- **宿主机内存**：部署前关闭 Windows 上占内存的应用/浏览器标签与 Docker Desktop；部署后持续观察 Windows 空闲内存、WSL free -h 与 kubectl top pods -n mind-base。若出现宿主级卡顿/OOM，优先降低负载或把 VM 内存分配调整后再试（需要关机重启 VM，按变更处理）。
- **存储**：75Gi PVC 放在 worker1（可用约 103.7GiB，占约 72%），剩余约 28GiB 给镜像（预计安装后数 GiB）、容器日志与 DB 增长；local-path 不强制 PVC 配额，写满会拖垮节点。请建立 worker1 磁盘 ≥70% 预警（见 §9.2）。
- **启动顺序**：清单有 initContainer 等依赖；首次拉镜像+初始化 MySQL/Postgres/app-pay Flyway 可能需要 5–15 分钟。不要中途删 Pod/PVC；耐心看 events。

### 5.4 CNI 与 NetworkPolicy 的现实

- 当前 CNI 是 Flannel v0.28.11：**没有 NetworkPolicy 控制器，NetworkPolicy 不生效**。不要照搬“生产加固清单”在没有策略引擎的集群上 apply NP 后宣称已隔离。
- 本 lab 的补偿控制：libvirt NAT 网络使 VM 仅 WSL 可路由；服务多为 ClusterIP；不要将 APISIX/DB/管理 API 暴露到 Windows 或 LAN；不要把不相关系统放进同一个 lab。
- 目标态：在真实生产集群从第一天使用 Cilium 或 Calico，实施默认拒绝 + 按 [01-prerequisites §4 协议矩阵](01-prerequisites.md) 显式放行；加入 egress 限制。**不要**在已有 Flannel 集群上直接叠加另一个 CNI 的策略组件（高风险）；若要在此 lab 验证 NP，应按变更流程重建集群 CNI 后再做（列入 backlog，不要阻塞首次部署）。

### 5.5 MetalLB / 入口地址

- 集群已配置 `lab-pool 192.168.123.240–250`；**不要** apply 仓库 `deploy/k8s/metallb.yaml`（172.31.47.200–210 是 AWS 示例地址）。
- 部署后 `kubectl -n mind-base get svc nginx` 应拿到 240–250 内地址；它只在 WSL/VM 网络内可用。Windows 不能直接访问；请走 §7.1 的 WSL port-forward + hosts。
- MetalLB speaker 没有 `dedicated=database` 容忍；若未来给 worker1 加污点，speaker 重启后不会调度到 worker1（2 个 speaker 仍可工作）；这也再次说明不要随意加污点。

---

## 6. Gate 2 — 部署 MindBase 最小可用栈

### 6.1 先生成 Secret/ConfigMap 并检查（不创建 workload）

```bash
cd "$HOME/mindbase-lab"
# --skip-apply 仍会写 Namespace/Secret/ConfigMap/节点标签，但不 apply Deployment/StatefulSet
bash deploy/k8s/bootstrap.sh --env-file .env.lab --refresh-env-k8s \
  --database-node k8s-worker1 --skip-apply
```

检查（不打印值）：

```bash
kubectl config current-context
kubectl -n mind-base get secret mindbase-env -o json | jq -r '.data | keys[]' | sort
kubectl -n mind-base get secret openresty-tls apisix-tls app-board-certs app-pay-tls postgres-tls api-key-encryption-key >/dev/null && echo "tls+masterkey ok"
kubectl -n mind-base get configmap
kubectl get node k8s-worker1 -L mindbase.io/database
stat -c '%a %n' "$HOME/mindbase-lab/.env.k8s"
```

预期：mindbase-env 的 key 包含 APP_CLOUD_ATTEST_SECRET 等必需项；.env.k8s 为 600；命名空间和 8 个 ConfigMap 存在；数据节点标签仅在 k8s-worker1。若 jq 未安装：WSL 一般已自带；没有就安装或改用 kubectl 的 jsonpath。

注意：bootstrap.sh --skip-apply 不是只读模式；它已经创建/更新 Secrets、ConfigMaps 和节点标签。若这是“首次部署”，无妨；如果集群已有数据，先读 §10 并备份。

### 6.2 应用清单

```bash
cd "$HOME/mindbase-lab"
bash deploy/k8s/bootstrap.sh --env-file .env.lab --refresh-env-k8s \
  --database-node k8s-worker1
```

（可选加 --wait，但它只是逐个 rollout status 且超时仅 WARN，不能代替下面自己的等待与验收。）

首次运行会拉取 19 个 Pod 所需镜像并初始化数据层；可另开一个 WSL 终端观察：

```bash
kubectl -n mind-base get pods -o wide -w
kubectl -n mind-base get pvc,pv -o wide
kubectl get events -A --sort-by=.lastTimestamp | tail -30
```

### 6.3 等待就绪并验证数据层

```bash
for r in $(kubectl -n mind-base get statefulset -o name); do
  kubectl -n mind-base rollout status "$r" --timeout=600s || echo "NOT READY: $r"
done
for r in $(kubectl -n mind-base get deploy -o name); do
  kubectl -n mind-base rollout status "$r" --timeout=600s || echo "NOT READY: $r"
done
kubectl -n mind-base get pods -o wide
kubectl -n mind-base get svc nginx
kubectl -n mind-base get hpa
```

期望：
- 6 个 StatefulSet 各 1/1（mysql、app-pay-mysql、mongo、redis、postgres、minio）；6 个 PVC Bound（合计 75Gi，位于 worker1）。
- 10 个 Deployment：apisix 2/2、openresty 2/2、app-cloud 2/2；其余 7 个 1/1；无 app-sandbox；合计 19 个 Pod。
- svc/nginx 有 EXTERNAL-IP（192.168.123.24x）。
- 常见初始化失败：app-admin 等 app-cloud；app-ts 等 mongo/redis/minio/postgres/app-user；openresty 等 frontend/app-ts/apisix/minio；app-pay 等 app-pay-mysql 与 Flyway。查看 kubectl -n mind-base describe pod / logs。

### 6.4 组件健康检查（port-forward 示例）

在独立终端里逐条执行（或写脚本循环）；不要把内部服务暴露到 LAN：

| 组件 | 命令（先 port-forward） | 期望 |
|---|---|---|
| OpenResty | `kubectl -n mind-base port-forward svc/nginx 8443:443` → `curl -kfsS https://127.0.0.1:8443/_edge/health` | `ok` / 200 |
| app-ts | `kubectl -n mind-base port-forward svc/app-ts 8000:8000` → `curl -fsS http://127.0.0.1:8000/health` | 200 JSON；含 `vector.available=true`（若 PG 正常） |
| app-user | 8006:8006 → `curl -fsS http://127.0.0.1:8006/health` | 200 |
| app-cloud | 8007:8007 → `curl -fsS http://127.0.0.1:8007/health` | 200 |
| app-content | 8004:8004 → `curl -kfsS https://127.0.0.1:8004/health` | 200（HTTPS） |
| app-content-mcp | 8019:8019 → `curl -fsS http://127.0.0.1:8019/health` | 200 |
| app-pay | 8002:8002 → `curl -kfsS https://127.0.0.1:8002/health` | 200（DB/Flyway 正常） |
| app-admin | 8016:8016 → `curl -fsS http://127.0.0.1:8016/health` | 200 |
| MinIO | 9000:9000 → `curl -fsS http://127.0.0.1:9000/minio/health/live` | 200 |

注意：port-forward 命令会占用前台；用完 Ctrl+C；同一本地端口不能重复绑定。若 app-ts 的 `vector.available=false`，检查 postgres 是否 Ready、证书 Secret 是否正确、app-ts 日志。

---

## 7. 入口访问、首次登录与管理台

### 7.1 从 Windows 浏览器访问 lab 入口

Windows 到 192.168.123.0/24 没有路由，MetalLB VIP 不可直达；**不要**用 `https://<EXTERNAL-IP>` 或 `https://localhost:8443` 作为日常入口。使用 WSL 端口转发 + 证书 SAN 中已有的 `mindbase` 主机名：

1. 在 Windows 的 hosts 文件加入（管理员编辑 `C:\Windows\System32\drivers\etc\hosts`）：
   ```text
   127.0.0.1 mindbase
   ```
2. 在 WSL 常驻终端里启动转发（保留该终端；它本身也让 WSL 保持活跃）：
   ```bash
   kubectl -n mind-base port-forward --address 127.0.0.1 svc/nginx 8443:443
   ```
3. （推荐）把 lab 的 dev CA 加入 Windows 当前用户受信任根，避免浏览器告警（仅限本机 lab；完成后可移除）：
   ```powershell
   certutil -user -addstore Root "\\wsl.localhost\Ubuntu\home\cooper\mindbase-lab\secrets\certs\openresty\dev-ca.crt"
   ```
   或者接受浏览器自签告警（仅 lab 调试）。
4. 浏览器打开 `https://mindbase:8443/`。此时页面 origin=`https://mindbase:8443`；由于 `SHARE_DOMAIN=mindbase:8443` 与当前 origin 一致，前端会走同源 API（`/mindbase/api/v1/...`），经 Windows localhost 转发 → WSL 8443 → OpenResty。

为什么不直接用 localhost:8443：前端 [deployment.ts](../../frontendv2/lib/api/deployment.ts) 中 `localGatewayOrigin()` 对 localhost 主机名会返回“协议+主机名”并**丢弃端口**（为本地开发时页面 :3000 → 网关 :443 设计），导致 API 被发到 `https://localhost/...`（443）；用不在该特例列表里的 `mindbase` 主机名（证书 SAN 已含）可避免。换主机名/端口需同步改 `SHARE_DOMAIN`、重建前端 `NEXT_PUBLIC_API_URL`，并核对证书 SAN。

### 7.2 管理台（app-admin UI）访问

K8s 只部署了 app-admin API（ClusterIP 8016），未部署 frontend-admin。lab 推荐：

```bash
# WSL 终端 A：保持转发
kubectl -n mind-base port-forward --address 127.0.0.1 svc/app-admin 8016:8016
```

```powershell
# Windows 终端 B（仓库根；需要 Node.js/pnpm）
cd frontend-admin
pnpm install
pnpm dev
```

浏览器打开 `http://localhost:3001`：Vite 把 `/api` 代理到 `127.0.0.1:8016`（WSL localhost 转发到转发进程；已实测 Windows→WSL 127.0.0.1 可用）。用户名 `admin`，密码为 `.env.lab` 的 `APPADMIN__SEED__PASSWORD`；首次登录强制改密。改密后把新密码存入密码管理器。

- 管理 API 为明文 HTTP，仅通过 port-forward 使用；**不要**把 8016 挂到 APISIX/OpenResty 或暴露到 Windows 0.0.0.0。
- 生产目标：单独部署内网管理台（修正 Nginx 上游为 `http://app-admin:8016`，不要照搬 Compose 的 HTTPS `app-admin-api:8016`），前面加 TLS/SSO/IP 白名单；不要复用用户端的公网入口。
- 不要把 `APPADMIN__SECURITY__TRUSTED_PROXIES` 设为 `10.0.0.0/8` 等大网段；无前置可信代理时保持为空。

### 7.3 首次用户登录

- 全新实例**没有内置用户**。app-user 支持：邮箱验证码注册（发送验证码需要 Resend，且浏览器会先走图形验证码/设备 attest，直接 curl 会被拒）、邮箱密码登录、Google OAuth。
- 最简：在登录弹窗用邮箱注册 → 去邮箱取验证码 → 设置密码。需 `EMAIL__API_KEY` 有效；测试发件人 `onboarding@resend.dev` 只能发到 Resend 账号邮箱；给其他人用必须配置已验证域名发件人并改 `EMAIL__FROM_EMAIL`。
- 若走 Google：配置 `GOOGLE__ENABLED=true`、`GOOGLE__CLIENT_ID/SECRET`、`GOOGLE__REDIRECT_URI=https://mindbase:8443/oauth/google/callback`（与 Google Console 完全一致），重启 app-user。
- 如果 `EMAIL__API_KEY` 为空但 UI 仍显示邮箱注册：那是 `/auth/features` 只看 `EMAIL__ENABLED` 的已知 UX 陷阱，发送验证码时会因“未配置 API Key”失败；按 preflight 提示补齐。

---

## 8. Gate 3 — AI 网关、端到端验收

### 8.1 先解决 AI 网关（当前不可达）

当前 `AI_GATEWAY__BASE_URL` 是公网 HTTP 地址；实测从 WSL 与 k8s-worker1 访问 `/v1/models` 均超时（连接 18080 超时），一般公网正常。这是环境/外部依赖问题，不是清单问题。二选一：

**方案 A（推荐先尝试）：修复/使用外部网关**
1. 确认网关主机存活、安全组/防火墙放行；从 k8s-worker1 执行 `curl -sS -m 8 -o /dev/null -w '%{http_code}\n' <BASE>/models` 应得到 HTTP 响应（401/403 也算网络可达）。
2. 强烈建议改用 **HTTPS**（正式证书或内网可信 CA），避免 `AI_GATEWAY__API_KEY` 与对话内容在公网明文传输；如只能走内网，使用 VPN/隧道。
3. 为 lab 创建独立 consumer（如 `mindbase-backend-lab`），key 写入 `.env.lab` 的 `AI_GATEWAY__API_KEY` 与网关配置；不要复用生产 key。
4. 网关需能路由：OpenAI 兼容 `/v1` 的 chat 与 embeddings；默认 embedding 模型 `text-embedding-v4`、维度 1024；native rerank 走 `/api/v1`（默认模型 `gte-rerank-v2`，或按实际修改 app-ts 配置并固定）。模型供应商 key 只放在网关，不入 `.env`/集群 Secret。
5. 更新 `.env.lab` 后重新同步：先 `bash deploy/k8s/bootstrap.sh --env-file .env.lab --refresh-env-k8s --database-node k8s-worker1 --skip-apply`，再 `kubectl -n mind-base rollout restart deploy/app-ts deploy/app-cloud`（Secret 更新不会自动重启 Pod；bootstrap.sh 重跑也不会重启）。
6. 验证：app-ts 日志无 401/404/timeout；用真实对话/上传触发一次；必要时检查集群内出网/DNS。确认 `/health` 正常后做 §8.2 业务验证。

**方案 B：集群内 Higress**（外部网关无法恢复或希望自包含）
- 在 lab 工作区取消 [deploy/k8s/kustomization.yaml](../../deploy/k8s/kustomization.yaml) 中 `30-apps/higress.yaml` 的注释；重新 apply 最小 overlay（或直接 `kubectl apply -k deploy/k8s-overlays/minimal`）；等待 `deploy/higress` Ready。
- 控制台仅 port-forward：`kubectl -n mind-base port-forward svc/higress 18081:8001`，打开 `http://127.0.0.1:18081`；配置 Provider（供应商 key/Base URL）、路由（`/v1` chat+embedding、`/api/v1` rerank）、consumer（key 与 `AI_GATEWAY__API_KEY` 一致）。细节见 [components/higress.md](components/higress.md)。
- 把 `AI_GATEWAY__BASE_URL` 设为 `http://higress:8080/v1`（集群内默认）；重跑 bootstrap（加 `--skip-apply` 与 `--refresh-env-k8s` 更新 Secret，不重建工作负载），再 `kubectl -n mind-base rollout restart deploy/app-ts deploy/app-cloud`。preflight 识别到 higress 主机会跳过外部探测（Gate 3 需在集群内验收）。
- 代价：Higress 1 副本（Recreate，RWO PVC 5Gi，约 250m/512Mi 请求、1C/2Gi 上限）加在已紧张的宿主内存上；且模型仍需要供应商 API key（Higress 只是网关，不提供模型）。生产固定镜像 digest、备份 `higress-data`。若只做基础层验收可暂时不启用，但不得标记“AI 可用”。

### 8.2 端到端验收（Gate 4 业务部分）

使用 [docs/deploy/verification.md](../deploy/verification.md) 的测试方法，在 K8s 环境执行并记录证据：

- [ ] 入口：Windows 浏览器打开 `https://mindbase:8443/` 页面正常；TLS 证书为 lab dev CA（或已信任）；无混合内容/控制台 API 报错。
- [ ] 用户：注册（邮箱验证码）→ 自动登录 → 退出 → 密码登录；刷新后登录态保持。记录测试账号（不要用真实敏感邮箱/密码）。
- [ ] 令牌边界：未登录访问 API 返回 401；普通用户访问管理 API 被拒。
- [ ] 笔记：新建笔记保存后刷新仍在；编辑保存。
- [ ] 云盘 + RAG：上传 UTF-8 文本 `haitang.txt`（内容含“海棠项目的验收代号为 HT-7392”）→ 解析/向量化状态至 done → 新对话选择该文件询问“海棠项目的验收代号是什么？”→ 回答包含 `HT-7392` 且来源指向 `haitang.txt`；SSE 流以 done 结束。若普通对话也失败，先查 AI 网关（§8.1）。
- [ ] 检索状态：app-ts `/health` 或日志显示向量库可用；PostgreSQL 中向量数据增长（只读查询）。
- [ ] 管理台：本地 frontend-admin + port-forward → admin 首登 → 强制改密 → 重新登录；用户列表、分享审核/受控预览（需 `APP_CLOUD_ADMIN_REVIEW_TOKEN` 两端一致）、审计页可打开。资金审计在 emptyDir 的丢失风险先记录。
- [ ] 计费/支付：lab 未配置支付宝凭据，渠道应不可用；不要做真实支付。若确要测支付，另立变更并只用沙箱 + 受控回调。
- [ ] 扩容：kubectl get hpa 有指标；kubectl top pods -n mind-base 正常；不要在这个 lab 做破坏性压测。
- [ ] 恢复性：删除一个 app-cloud Pod / 一个 openresty Pod，观察自动重建并恢复 Ready（数据 PVC 不动）。
- [ ] 版本记录：记录 commit、镜像 tag/digest、配置摘要（不含密钥）、执行人、时间、结果、异常日志位置。

若某项失败：保留现场，收集 kubectl -n mind-base describe pod、logs --previous、events 与相关日志；按 [05-troubleshooting](05-troubleshooting.md) 定位；修复后从对应 Gate 重新验证，不要口头豁免。

---

## 9. Gate 4 — 可运维、可恢复与安全基线（上线前必须）

### 9.1 备份与恢复（硬要求）

仓库**没有** K8s 备份脚本（[04-operations §4](04-operations.md) 与 [05-troubleshooting](05-troubleshooting.md) 都明确要求自建）。local-path 是 `Delete` 回收且 teardown 是 `rm -rf`，**删除 PVC=永久丢数据**。

需要备份的对象：
1. **MySQL 主库** `mind_base`；**app-pay MySQL** `app_pay`；
2. **PostgreSQL** `mind_base_ts`（向量表理论上可重灌，但全量备份仍推荐；重灌需网关 embedding 可用且耗时）；
3. **MongoDB**（笔记正文/修订、quiz、board 等）；
4. **MinIO** 对象（云盘文件、HLS、产物）；**Redis**（AOF/RDB：队列/幂等/支付对账状态；按 RPO 决定）；
5. **配置与密钥**：mindbase-env、TLS Secrets、api-key-encryption-key、ConfigMaps、.env.lab、.env.k8s、secrets/（含 dev CA key）、app-pay/certs/；如启用 Higress 还有 higress-data PVC；启用沙箱还有 OpenSandbox values/key。
6. 集群级：etcd 快照或 VM 快照（lab 可选，生产必须）。

**手动基线命令**（示例；先在小数据量/维护窗口演练；不要将输出留在共享目录）：

```bash
umask 077
B="$HOME/mindbase-lab/backups/$(date +%F_%H%M)"; mkdir -p "$B"
# 1) MySQL 主库 / 2) app-pay 库
kubectl -n mind-base exec statefulset/mysql -- sh -c \
  'mysqldump -uroot -p"$MYSQL_ROOT_PASSWORD" --single-transaction --routines --triggers --databases mind_base' > "$B/mind_base.sql"
kubectl -n mind-base exec statefulset/app-pay-mysql -- sh -c \
  'mysqldump -uroot -p"$MYSQL_ROOT_PASSWORD" --single-transaction --routines --triggers --databases app_pay' > "$B/app_pay.sql"
# 3) PostgreSQL（TLS 强制；先确认容器内 pg_dump 可连）
kubectl -n mind-base exec statefulset/postgres -- sh -c \
  'PGPASSWORD="$POSTGRES_PASSWORD" pg_dump -U mindbase -d mind_base_ts --clean --if-exists' > "$B/mind_base_ts.sql"
# 4) MongoDB（先确认镜像内有 mongodump；若没有，改用带 mongodb-database-tools 的临时 Job/容器）
kubectl -n mind-base exec statefulset/mongo -- sh -c 'command -v mongodump' || echo "请用工具镜像执行 mongodump"
# 有 mongodump 时：
# kubectl -n mind-base exec statefulset/mongo -- sh -c \
#   'mongodump --username "$MONGO_INITDB_ROOT_USERNAME" --password "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin --archive' > "$B/mongo.archive"
# 5) 配置/密钥（导出为 YAML 后立即加密；明文不进 Git/网盘）
kubectl -n mind-base get secret mindbase-env openresty-tls apisix-tls app-board-certs app-pay-tls postgres-tls api-key-encryption-key -o yaml > "$B/secrets.yaml"
kubectl -n mind-base get configmap mysql-init-sql mysql-conf mongo-conf redis-conf postgres-conf apisix-config openresty-conf openresty-lua -o yaml > "$B/configmaps.yaml"
ls -lh "$B"
```

- **MinIO**：生产用 `mc mirror` 到外部 S3/对象存储或存储快照；lab 无快照能力，可在停写窗口用 `mc mirror` 或对已停止写入的目录做归档。不要用“正在写入时的单文件 tar”冒充一致性备份。云盘是用户核心数据，必须在验收前至少完成一次可验证的 MinIO 备份。
- **Redis**：已启用 AOF+RDB；停机窗口可备份 `/data`；但 Redis 恢复后队列/幂等状态可能变化，涉及支付时需对账。lab 若未启用真实支付，重建缓存可接受，但仍要记录。
- **加密与异地**：备份文件压缩 + GPG/age 加密后传输到集群外；校验 SHA256；保留至少一份离线介质；访问受控。备份含密钥/密文，按最高敏感级别管理。
- **恢复顺序**：停应用层（缩容或删入口流量）→ 校验并恢复 Secret/ConfigMap → 恢复数据层（按 MySQL、PG、Mongo、MinIO、Redis 各自工具）→ 数据层 Ready + 数据校验 → 启应用层 → 执行 §8.2 业务验收。
- **恢复演练**：至少一次；建议在维护窗口：先做备份，再在一个临时 MySQL/PG 容器或还原库中导入并核对关键表行数/最近记录；MinIO 任选一个对象校验可读；全栈隔离恢复（如克隆 VM 或第二套 namespace）纳入生产前必做项。**没有经过恢复验证的备份不得视为备份。**
- **RPO/RTO**：lab 目标可自定（例如 RPO≤24h、RTO≤4h 作为演练目标），但不能对外承诺生产 SLA；生产按业务定并自动化（CronJob/外部备份系统 + 监控告警 + 定期演练）。

### 9.2 监控、日志与审计

- **已装**：metrics-server（§5.2）→ kubectl top、HPA。
- **lab 最小增量**：至少用外部（Windows/另一台机器）定时探测入口健康与 HTTPS 证书有效期；或加一个很轻量的 kube-state-metrics + node-exporter + Prometheus（短保留）+ 告警规则，**先确认宿主内存余量**；不要在 16GB 宿主上装完整 kube-prometheus-stack + 大量 dashboard。
- **建议告警**：节点 NotReady；Pod CrashLoop/NotReady/重启次数；PVC 使用率 >80%（需要 node-exporter/kubelet 指标；local-path 不自动告警）；worker1 磁盘 >75%；内存压力/驱逐；5xx；AI 调用失败率/延迟；支付回调/退款失败（若启用）；证书 <30 天过期；备份任务失败。
- **日志/审计丢失风险**：
  - 各服务文件日志在 /app/logs 的 emptyDir；Pod 重建即丢；app-ts 仅 stdout。请配置节点日志采集（Fluent Bit/云日志）或至少接受 lab 限制并保留 kubectl logs 归档。
  - **app-admin 资金审计** pay-audit.jsonl（保留 365 天）也在 emptyDir，Pod 重建即丢；在启用任何真实支付/补偿/退款前，必须改为外部日志采集或持久卷 + 审计可检索。lab 阶段不启用真实资金操作。
- 验收证据：记录一次 kubectl top、HPA 状态、告警测试（可手动触发一个测试告警）与日志检索路径。

### 9.3 安全加固清单（按优先级）

**Gate 2 前后应做（lab 基线）**
- [x] 独立环境/独立强密钥/独立主密钥；密钥文件 ext4 600、目录 700；备份加密（§4）。
- [x] 不启用沙箱、不启用真实支付宝；管理 API 仅 ClusterIP + port-forward。
- [ ] 重建前端镜像并固定新 digest；固定其他 first-party 镜像，记录 base 镜像版本；禁用 :latest 作为发布依据。
- [ ] 启用 80→443 跳转（仅当入口证书已匹配正式/lab 域名且需要 HTTP 入口时；lab 端口转发只开 443，可暂不做）。改法：[openresty/nginx.conf](../../openresty/nginx.conf) 的 80 server 保留 ACME 与 /_edge/health，其余 location / { return 301 https://$host$request_uri; }；443 server 保留 include /etc/openresty/locations.conf;；重建 openresty-conf 并滚动重启；验证 probe、ACME、跳转。
- [ ] 检查 Secret 键无空字符串（尤其 PAY_INTERNAL_KEY 等；空值会被 Spring 当作已设置而不回落）；preflight 已覆盖 lab 必填项。
- [ ] 对 api-key-encryption-key、secrets/、.env* 做访问控制与离线备份；生产用外部密钥管理。

**生产前必须补齐（lab 不阻塞，但不得宣称已满足）**
- 容器/命名空间安全上下文：为 app-ts、app-pay、frontend、apisix、openresty 与 6 个数据 StatefulSet 增加 runAsNonRoot/非 root UID、allowPrivilegeEscalation:false、capabilities.drop:[ALL]、seccompProfile: RuntimeDefault；评估 readOnlyRootFilesystem 与可写卷；automountServiceAccountToken:false 补齐，独立 ServiceAccount；命名空间 Pod Security 在完成改造并验证后升至 restricted（当前直接设会拒绝启动）。
- 入口/内部 TLS：替换 dev CA；正式证书自动轮换（cert-manager/ACME DNS-01）；APISIX→app-content/app-pay 上游证书校验（当前 https_verify_certificate:false），内部 HTTP 服务用策略网络隔离或改 TLS；MySQL/Mongo/Redis/MinIO 明文内网流量加密或严格分段。
- 策略型 CNI + 默认拒绝 NetworkPolicy + egress 控制（见 §5.4）。
- RBAC 最小权限与 break-glass；部署者与读者分离；kubeconfig 不进仓库；审计日志集中留存。
- 镜像供应链：CI 固定 digest、SBOM、漏洞扫描、签名/准入策略；私有镜像仓库；镜像站仅 lab 过渡。
- 数据层 HA：迁移到托管 MySQL/Mongo/Redis/PostgreSQL/MinIO 或 Operator 集群 + 快照/PITR；单副本组件加副本/PDB/反亲和；按容量压测调 requests/limits。
- 管理台与支付：内网管理台 + SSO/IP 白名单；资金审计持久化；支付回调安全（验签/金额校验/幂等已有实现，但需要真实环境联调与对账演练）。
- 前端构建进 CI（带 build args/按环境），不再依赖个人本地构建。

### 9.4 生产晋升条件（何时可以说“企业级上线”）

以下全部满足前，本 lab 只能作为研发/验收环境：
1. 部署到独立生产基础设施：≥3 控制面、≥3 故障域 worker、云 LB/正式 DNS/TLS、托管/HA 数据与对象存储、备份异地保存。
2. 完成 [standard.md](../deploy/standard.md) 的 S0–S7 发布门禁与 [verification.md](../deploy/verification.md) 全部适用业务验收；完成至少一次全栈恢复演练并记录 RPO/RTO。
3. 监控/日志/审计/告警已运行并有人值班；安全加固清单关闭或经风险负责人书面接受；无真实支付/敏感数据在未加固环境运行。
4. 镜像从 commit 构建并固定 digest；GitOps/CI 发布与回滚演练完成；变更评审与发布记录留痕。
5. 完成容量压测（按预期并发与数据量）与 OOM/故障注入演练；主机/磁盘/连接池余量有量化依据。

---

## 10. 运行手册（Runbook）

### 10.1 冷启动 / 唤醒

1. 启动 WSL 并保持常驻：wsl.exe -d Ubuntu -- sleep infinity（或打开 Ubuntu 终端）。
2. 执行 §4.1 wait_mindbase_cluster（约 2–4 分钟；冷启动后 API/CNI/ingress 短暂异常属正常）。
3. kubectl -n mind-base get pods,pvc 确认 19 个 Pod Running、PVC Bound；kubectl top nodes 正常。
4. 若刚唤醒，重新启动 §7.1 的 port-forward。

### 10.2 发布 / 升级 / 回滚

- **发布前**：记录当前 commit、镜像 tag/digest（kubectl -n mind-base get deploy,statefulset -o wide）；备份并验证；审阅 target 变更（含 DB 迁移）；在 lab 工作区用 kubectl diff -k deploy/k8s-overlays/minimal 预演。
- **更新镜像**：修改 lab 工作区清单/images: → apply → 逐项 rollout status → 跑 §8.2 验收。前端换域/前缀必须重建并更新镜像。
- **回滚**：将 images: 改回上一组 tag/digest 并 apply，或对单个无状态 Deployment 执行 kubectl rollout undo。多服务发布回滚需按依赖顺序（先停新入口/回退应用，再评估数据）；**DB 迁移（app-pay Flyway、app-user 启动迁移）不可简单回退**：若结构不兼容，需停写、用升级前备份在隔离环境恢复并核对新增写入，再切回；支付相关先对账。
- **embedding 模型/维度**：上线后变动是红线；必须清空/重建向量表并全量重灌；Gate 前固定模型/维度并记录。
- **配置/Secret 变更**：改 .env.lab → bootstrap.sh --env-file .env.lab --refresh-env-k8s ... --skip-apply → 重启对应 Deployment；只改 Secret 不重启不会生效。bootstrap.sh 不会自动滚动重启。
- **不要**在已初始化环境运行 scripts/init-env.sh --force（会轮换数据库/内部 key/管理员种子等，破坏现有环境）；本 lab 不用 init-env，改用 .env.lab。

### 10.3 密钥/证书轮换要点

- DB 密码：先改库内用户密码（ALTER USER 等），再更新 Secret 与 DSN，最后重启依赖服务；MySQL/Postgres/Mongo 初始化密码只在空数据卷第一次生效。Redis 改密需同步配置并重启。MinIO 根凭据变更影响数据目录认证，谨慎规划。
- 主密钥：**不能只换 Secret**；必须先用旧密钥解密、新密钥重加密存量数据，再切换；丢失不可恢复；更换前备份。
- 成对密钥：AI_GATEWAY__API_KEY ↔ 网关 consumer；APP_CLOUD_ATTEST_SECRET（app-cloud 两副本共享）、APP_CLOUD_ADMIN_REVIEW_TOKEN、SANDBOX_ADMIN_TOKEN、MINIO_EVENT_TOKEN、MCP_KEY_VERIFY_KEY、PAY_INTERNAL_KEY/PAY_READONLY_KEY/PAY_OPS_KEY（APISIX 与对应服务）必须双边同步并重启相关全部工作负载；PAY_INTERNAL_KEY 等不要写空字符串。
- entry TLS：替换 openresty-tls（保留 dev-ca.crt 以维持内部信任）→ 滚动重启 deploy/openresty；域名/SAN 必须匹配访问地址；如同时改内部 CA，需同步更新多个 TLS Secret 与信任锚，属于较大变更，先备份并小范围验证。
- 任何轮换都先备份，按“先改接受方/双写或维护窗口，再切齐”的顺序；记录回滚方式。

### 10.4 常见故障速查

| 现象 | 优先检查 / 处理 |
|---|---|
| kubectl 报 6443 refused / no route / timeout | WSL 可能已休眠或正在重启：先按 §4.1 常驻并等待；查 virsh list --all、wait_mindbase_cluster |
| Pod ImagePullBackOff | 查看 events 中的具体镜像；VM 内 sudo crictl pull <image> 验证镜像站；确认 certs.d 镜像配置；新 tag 可能镜像站未缓存 |
| 数据 Pod Pending | 数据节点 label 是否唯一在 k8s-worker1；是否误加 dedicated=database 污点（local-path helper 不容忍）；PVC/存储容量/节点状态 |
| CreateContainerConfigError | Secret 键缺失（如 APISIX_*、PAY_*、APPADMIN seed）；用 preflight/逐键检查；.env.lab 遗漏或 .env.k8s 未 refresh |
| app-admin 一直 Init | 等 app-cloud Service 就绪；看 initContainer 日志；不要绕过 |
| app-ts 一直 Init | 等 mongo/redis/minio/postgres/app-user 就绪；检查证书/密码；看日志 |
| openresty Init 或入口 502 | 等 frontend/app-ts/apisix/minio 就绪；查看 openresty logs 与 ConfigMap 挂载；确认证书 Secret |
| 401/403、MCP/会员 403 | 检查 APISIX 各 consumer key 是否独立且与调用方一致；bootstrap.sh refresh 后是否重启相关服务；Secret 是否为空字符串 |
| 页面正常但 API 404/指向 localhost | 很可能仍是旧的前端镜像/host 用错：用 https://mindbase:8443，检查 .next/routes-manifest.json 或浏览器 Network 中 API 是否为 /mindbase/api/v1/...；重建前端并固定 digest |
| 浏览器证书/域名告警 | 使用 hosts 名 mindbase、信任 lab dev-ca.crt；直接 IP 访问会 SAN 不匹配；正式环境用正式证书 |
| AI 对话/向量化失败 | 从 VM 测网关 /v1/models；核对 AI_GATEWAY__BASE_URL（必须带 /v1，内网 Higress 用 http://higress:8080/v1）与 consumer key；Secret 更新后是否 rollout restart app-ts/app-cloud；查网关路由/供应商 key |
| kubectl top 不可用、HPA unknown | metrics-server 未装/未 Ready；按 §5.2；检查 --kubelet-insecure-tls 与 APIService 状态 |
| 用户收不到验证码 | Resend key 缺失/无效；发件人未验证（onboarding@resend.dev 只可发到账号邮箱）；查 app-user 日志；EMAIL__FRONTEND_URL 影响重置链接目标 |
| Admin 登录失败/启动退出 | 种子密码取自 .env.lab（不是旧 .env）；缺失/弱口令/app-admin 会 fail-closed；改 Secret 不会重置已有账户，需在控制台/DB 处理 |
| 宿主机卡顿、Pod 被 OOMKilled/Evicted | 关闭 Windows 重内存应用；看 kubectl top nodes/pods、dmesg/events；不要在 16GB 宿主加沙箱或重型监控；评估降低 Postgres limit 或扩容 VM |
| 磁盘告警 | worker1 /opt/local-path-provisioner 与节点磁盘；清理旧镜像（sudo crictl rmi --prune 谨慎）或扩容；先备份再处理 DB 增长 |

### 10.5 暂停与卸载（谨慎）

- **不要**执行 kubectl delete -k deploy/k8s... 来“停服务”：清单含 Namespace，且会连带删除 Secret/PVC，local-path 的 PVC 删除即删数据。
- 临时维护：先摘入口/停流量，等后台任务结束；记录 HPA/副本；按需缩容应用层，保留 namespace/Secret/PVC/数据服务；恢复后按原副本与 HPA 还原并验收。
- 永久退役：先确认备份已恢复到隔离环境；再逐项删除应用、入口、数据 PVC/PV、namespace；OpenSandbox/MetalLB 等集群级资源单独处理，不要误删其他租户的 CRD 或地址池。本 lab 的笔记本卸载还包括停止/删除 libvirt VM 与 WSL 配置，按你的环境文档另管。

---

## 11. 附录

### A. lab 必需与重要环境变量（不打印值）

| 类别 | 键 | 说明 |
|---|---|---|
| 必填（bootstrap 会硬校验） | APISIX_CONSUMER_KEY、APISIX_MCP_KEY、APISIX_SANDBOX_KEY、CONTENT_MCP_SERVICE_KEY、MYSQL_PASSWORD、MYSQL_ROOT_PASSWORD、RDBMS__URL、MONGO_PASSWORD、MONGO__URI、REDIS_PASSWORD、REDIS__URL、POSTGRES__PASSWORD、PAY_MYSQL_PASSWORD、PAY_MYSQL_ROOT_PASSWORD、MINIO_ACCESS_KEY、MINIO_SECRET_KEY、AI_GATEWAY__API_KEY、APPADMIN__SEED__PASSWORD | 4 个 APISIX key 必须互不相同；DSN 与密码一致；K8s 下 Redis 用 redis:// 明文 6379，Mongo URI 不带 tls=true（bootstrap 会转换/校验） |
| lab 额外必填（preflight 校验） | APP_CLOUD_ATTEST_SECRET、PAY_INTERNAL_KEY、PAY_READONLY_KEY、PAY_OPS_KEY | ATTEST 至少 32 字节（推荐 64 hex）→ app-cloud 2 副本共享；PAY_* 独立且非空，避免 APISIX consumer/Spring fallback 不一致 |
| 网关/入口 | AI_GATEWAY__BASE_URL、AI_GATEWAY__API_KEY、SHARE_DOMAIN、SHARE_PUBLIC_IP | BASE_URL 必须带 /v1 且从 VM 可达；API_KEY 是网关 consumer key 非供应商 key；lab 不设 SHARE_PUBLIC_IP |
| 用户登录 | EMAIL__API_KEY、EMAIL__FROM_EMAIL、EMAIL__FRONTEND_URL；或 GOOGLE__ENABLED/CLIENT_ID/CLIENT_SECRET/REDIRECT_URI | 无用户种子；Resend 测试发件人仅限账号邮箱；生产用已验证域名 |
| 其他安全令牌/可选 | MINIO_EVENT_TOKEN、APP_CLOUD_ADMIN_REVIEW_TOKEN、MCP_KEY_VERIFY_KEY、PURGE_TOKEN、LANGSMITH_API_KEY、CONTENT_MCP_AUTH_TOKEN、SANDBOX_ADMIN_TOKEN/OPENSANDBOX_API_KEY | 缺省时分别影响 MinIO 事件结算、管理台受控预览、动态 MCP Key、缓存清除、追踪、沙箱等；lab 最小部署按需设置；沙箱 keys 本 lab 不使用 |
| 不应出现在 lab | ALIPAY_*、生产正式证书/主密钥、生产 AI consumer key、生产邮箱/域名凭据 | 删除 ALIPAY 凭据以禁用渠道；不要复用生产凭据 |

### B. 2026-12-21 first-party 镜像 digest 快照（仅作记录/锁版本参考）

| 镜像 | digest（当日 mirror 读到的 index digest） |
|---|---|
| atoncooper/mind-base-apisix | sha256:b7cd6ff579f09864f64bc97be2951ebbc97231dfefa0acda8157268a2bd28713 |
| atoncooper/mind-base-app-admin | sha256:ba3f685c4734235080866bb335827814435507c8b88138aea82304398c9ba540 |
| atoncooper/mind-base-app-cloud | sha256:dcca622cd0ef65448efd023877535a351490d35862bfcd5d162da245ae1b9684 |
| atoncooper/mind-base-app-content | sha256:9a3e06e1fbc5a31ba93bdb5c6133dc8f7cf98689c876058f10dd0b2624696b21 |
| atoncooper/mind-base-app-content-mcp | sha256:61dd5839c00d363471c76fd7ae67e9bbd88ad8952277760808357d5cba5e7cbb |
| atoncooper/mind-base-app-pay | sha256:e9ae95f28f522c8fce591de256ea811884b8c6dfe95d71e220d3892ed38d3e79 |
| atoncooper/mind-base-app-ts | sha256:5b2c05e6131f585f83bec0f1a6323f06fff0877c2eb18de18c837d806d5fc2a0 |
| atoncooper/mind-base-app-user | sha256:756da2243a96d0b97ee55f67b5fad42d586449261f78d21c6a2e5328e12ebe65 |
| atoncooper/mind-base-app-sandbox | sha256:b714807f734e766eec301c89f2cf01b4f0de3ecd38105ad4e2128f6662617d94 |
| atoncooper/mind-base-minio | sha256:e53cb70b123a48c5a8b5dee64fe615449d072f882e1480840d3dd58297a298a1 |
| atoncooper/mind-base-frontend:latest | sha256:6b27de6601cb196bdcf75e8f54b26a9e86d4893429f1319340055094dd24eb2b（**不可用，见 §4.4，需重建**） |

> 上表仅用于说明排查时读取到的版本；完整 digest 请在发布时通过 registry API、docker buildx imagetools inspect 或 crane digest 重新解析并写入发布记录。生产以 CI 从目标 commit 构建的 digest 为准；不要盲抄本表。基础镜像（mysql:8.4、mongo:7、redis:7-alpine、pgvector/pgvector:pg17、openresty:1.27.1.2-alpine、busybox:1.36）也应在发布时固定并记录 digest。

### C. 快捷命令索引

```bash
# 在 WSL 中
kubectl config current-context
kubectl get nodes -o wide
kubectl -n mind-base get pods,pvc,svc,hpa -o wide
kubectl -n mind-base get events --sort-by=.lastTimestamp | tail -30
kubectl -n mind-base logs deploy/app-ts --tail=100
kubectl -n mind-base logs statefulset/mysql --tail=100
kubectl -n mind-base rollout restart deploy/app-ts deploy/app-cloud
kubectl -n mind-base port-forward --address 127.0.0.1 svc/nginx 8443:443
kubectl -n mind-base port-forward --address 127.0.0.1 svc/app-admin 8016:8016
bash deploy/k8s/wsl-lab-preflight.sh --env-file .env.lab --database-node k8s-worker1
```

### D. 参考文档

- 部署总览与拓扑：[docs/kubernetes/README.md](README.md)
- 前置/网络/镜像：[01-prerequisites.md](01-prerequisites.md)
- Secret/ConfigMap 键与发布：[02-secrets-and-configmaps.md](02-secrets-and-configmaps.md)
- 部署与组件健康检查：[03-deploy-and-verify.md](03-deploy-and-verify.md)
- 运维/备份/升级/密钥轮换：[04-operations.md](04-operations.md)
- 排障与已知限制：[05-troubleshooting.md](05-troubleshooting.md)
- 单机标准与发布门禁 S0–S7：[docs/deploy/standard.md](../deploy/standard.md)
- 业务验收：[docs/deploy/verification.md](../deploy/verification.md)
- 组件细节：[components/README.md](components/README.md)（尤其 frontend.md、higress.md、openresty.md、app-admin.md、app-pay.md、app-user.md）
- 实现清单：[deploy/k8s/README.md](../../deploy/k8s/README.md)

---

*本文基于 2026-12-21 的实测与代码审阅编写。环境状态（节点 IP、WSL 行为、镜像 digest、证书有效期）会变化；执行前请以 preflight 与现场命令的输出为准，并把实际证据记入发布记录。*
