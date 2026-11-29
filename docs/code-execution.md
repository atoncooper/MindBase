# 代码执行（run_code 链路）

> 本文描述应用侧怎么把一段代码交给隔离沙箱、拿到什么结果、失败时如何降级。
> 控制层实现细节见 [features.md](features.md) §5 与 [academic-agent.md](academic-agent.md) §沙箱；部署见 [deploy/docker/opensandbox](../deploy/docker/opensandbox/README.md)。
> 智能沙箱（持久工作区 / 管理员预置依赖 / 产物保留）契约见 [smart-sandbox.md](smart-sandbox.md)，本文 §五 只描述 app-ts 侧可见行为。

---

## 一、工具契约

`run_code` 由 `code` 与 `academic` 子 agent 使用，输入：

| 字段 | 类型 | 说明 |
|------|------|------|
| `language` | `javascript` / `python` | 运行语言 |
| `code` | string，1–20000 字符 | 完整代码 |
| `timeoutMs` | 正整数，可选 | 单次执行预算，默认 10000 |

身份（`uid`）由工具运行时从 `ToolRunContext` 注入，**不是** LLM 可写字段；它经 `X-Uid` 头传给控制层，用于配额、租约与审计归属。

返回给模型的是中文纯文本：`exit` / `exit_code` / `execution_id` / 产物列表 / stdout（截断 4000 字符）/ stderr（截断 2000 字符）。

`run_code` / `sandbox_bash` / `sandbox_pwsh` 的工具描述同时声明：运行期包安装已禁用（只有管理员预置的包可用）、`/workspace` 按用户跨运行持久、`/code` / `/output` 为规范路径、产物导出 MinIO 有保留期。stderr 命中 `ModuleNotFoundError` 或安装被拦截标记时，结果末尾会追加中文「依赖缺失」指引（见 §五）。

---

## 二、执行边界

工具层唯一沙箱边界是 `CodeExecutionPort`，组合根按配置选择实现：

```text
run_code ──► CodeExecutionPort
                ├── HttpCodeExecution   POST /v1/executions + 轮询（X-API-Key + X-Uid）
                └── NoopCodeExecution   sandbox.enabled=false 时的诚实降级
```

- `HttpCodeExecution`：向 app-sandbox 创建执行，轮询到终态；本地超时与取消信号都收敛为「不可用」。
- `NoopCodeExecution`：不执行任何代码，返回统一的可读错误。

**失败策略**：两种实现都**不允许抛出**到 ReAct 循环。任何失败都返回 `sandboxAvailable=false` + 中文 `error`，模型据此告诉用户「代码没有被实际运行」，绝不伪造成功结果。

---

## 三、调用链

```text
agent (run_code)
  │
  ▼
app-ts  CodeExecutionPort
  │  APISIX key-auth  /internal/sandbox/v1/*
  ▼
app-sandbox :8017（Go 控制层）
  │  租约复用 → 配额校验 → 准入队列 → 运行时执行 → 产物登记 → 审计
  ▼
OpenSandbox lifecycle + execd（隔离容器内执行）
```

控制层职责：

- **租约复用**：`uid + project + purpose + specHash → lease`，TTL 到期回收，避免每次执行新建沙箱；
- **配额**：`academic_run` / `sandbox_concurrent` / `sandbox_cpu_seconds` / `sandbox_artifact_bytes` × 会员档位；
- **准入**：全局与每 uid 并发上限、有界队列（满则 503 / 429）；
- **审计**：uid / 项目 / 镜像 / 耗时 / exitCode / 产物 hash / request_id 全生命周期落 `sandbox_audit`；
- **回收**：执行超时、租约 TTL、孤儿 sweeper。

---

## 四、结果与持久化

| 数据 | 位置 | 说明 |
|------|------|------|
| 执行记录 | MySQL `sandbox_execution` | 状态机、stdout/stderr 预览、exitCode、耗时、request_id |
| 租约 | MySQL `sandbox_lease` | 复用键、运行时 id、TTL |
| 产物元数据 | MySQL `sandbox_artifact` | name / size / sha256 / type / objectKey |
| 审计 | MySQL `sandbox_audit` | 全生命周期事件与 actor |
| 学术执行记录 | Mongo `academic_runs` | 脚本 sha256 / exitCode / 产物 / 耗时（`academic_evidence` 工具写入） |
| 产物对象 | MinIO | 预签名短时效 URL |

控制层对 stdout/stderr 只保留截断预览（`previewBytes`），管理台不展示代码正文与完整输出；产物只暴露元数据与短时效链接，不提供下载。

---

## 五、智能沙箱（Smart Sandbox）

> 契约与数据模型见 [smart-sandbox.md](smart-sandbox.md)。本节只描述应用侧（app-ts）可见的行为。

### 5.1 持久工作区

| 路径 | 说明 |
|------|------|
| `/workspace` | 每 uid 一个命名卷（K8s: PVC），**跨 lease / 跨运行持久**，容器回收不删卷；空闲 TTL 默认 30 天，容量按档位配额（free 200MiB / vip 2GiB / svip 10GiB），超限按 LRU 回收 |
| `/code` | 符号链接 → `/workspace/code`，代码规范路径（对 agent/用户文档统一用它） |
| `/output` | 符号链接 → `/workspace/analysis/outputs`，产物默认落盘与默认 glob 目录 |
| `/workspace/home` | `HOME`，工具缓存等按用户持久 |

同一 uid 的后续执行继续读写同一工作区，所以「上传输入文件 → 执行 → 下次继续处理」不需要重新准备数据。工具描述与 `code` / `main` prompt 同步声明这些路径，避免模型把沙箱当成一次性容器。

### 5.2 禁止运行期安装

- 运行镜像为硬化镜像：移除 pip/setuptools/ensurepip；`pip`/`pip3` 是 shim（写 `/workspace/.sandbox/blocked-install.log` 后非零退出）；site-packages 只读；pypi/npm 等包源出口被 egress 策略拦截。
- **只有管理员预置的包可用**：管理员在管理台执行依赖解析 → 确认 → 构建包层，新 lease 挂载只读包层（`/opt/sandbox-packages`，经 `PYTHONPATH` 注入）后生效；旧 lease 不自动变化。
- agent 工具描述与 `code` / `main` prompt 明确要求：**绝不尝试** pip / uv / ensurepip / npm / yarn 安装，也不通过联网下载绕过；安装尝试会被拦截并计入管理员「缺失依赖」统计。

### 5.3 缺失依赖上报与工具指引

1. app-sandbox 在每次执行后扫描 bash/python 代码中的 pip/ensurepip/uv 安装尝试（`blocked_install`），并解析 stderr 的 `ModuleNotFoundError: No module named 'x'`（`import_error`），归并到 `sandbox_package_event` 按热度统计，管理台可一键加入安装。
2. app-ts 工具层 `src/tools/code/dependency-guidance.ts` 对 `run_code` / `sandbox_bash` / `sandbox_pwsh`（以及复用同一执行函数的 `sandbox_grep`）的 stderr 做后处理：命中 `ModuleNotFoundError` / `No module named` / node `Cannot find module` / 安装被拦截标记时，在结果末尾追加固定中文指引——「缺少依赖 X；运行期安装已禁用，已上报管理员评估；请如实告知用户该任务无法在当前沙箱执行，不要伪造结果或反复重试安装」。
3. `run_code` 命中依赖缺失时**不再提示**「加大 timeout 重试」，改为明确「依赖缺失不属于可重试错误」，防止模型循环安装/重跑。
4. 行为红线：不伪造 stdout / exit code / 产物；未实际执行必须如实说明（见 §二 失败策略）。

### 5.4 产物与保留期

- 产物默认从 `/output`（`/workspace/analysis/outputs`）收集，导出到 MinIO bucket `sandbox-artifacts`，key 形态 `sandbox/{uid}/{yyyy}/{mm}/{executionId}/{sha16}-{name}`。
- 对外只给**短时效预签名 URL**（默认 15 分钟），聊天文件卡片可下载；产物元数据在 MySQL `sandbox_artifact`。
- 保留期按会员档位：free 7 天 / vip 30 天 / svip 90 天；每 uid 另有产物容量配额（free 200MiB / vip 2GiB / svip 10GiB），超限按 LRU 回收；孤儿产物对账 + MinIO lifecycle 兜底；「保存到云盘」后可提前回收。
- 过期后对象不可恢复；需要长期保存应引导用户保存到云盘/项目空间。工作区（`/workspace`）与产物（MinIO）生命周期相互独立。

### 5.5 存储生命周期（控制层）

> 数据模型/API 契约见 [smart-sandbox.md](smart-sandbox.md) §2/§3/§4；实现位于 `app-go/app-sandbox`（`internal/service/workspace.go`、`artifact_lifecycle.go`）。

**工作区卷不属于容器生命周期。** 每个 uid 一个 Docker 命名卷 `sandbox-ws-{uid}`（K8s 为同名 PVC），挂在 `/workspace`；`runtime.Delete` 只销毁沙箱容器，**从不删除卷**，所以释放/过期 lease 后文件仍在，下一次 lease 继续读写。卷的回收只有两条路径：

1. **TTL/LRU sweeper**（`workspace.sweepIntervalSeconds`，默认 900s）：选中过期的、或超出该 uid 会员档位配额（`workspace.quota.*`）且未 pin 的工作区，起一个**短生命周期 helper sandbox 挂载同一卷**，`rm -rf` 卷内条目后重建 `code/analysis/outputs/home`，随后更新 `sandbox_workspace.used_bytes/state` 并落审计。
2. **管理台手动清理**（见下）；同样经 helper sandbox，不直接操作宿主文件系统。

**绝不在使用中回收**：sweeper 与手动 purge 都会先检查该 uid 是否还有 active lease（creating/ready/busy/idle）或 queued/running 执行；有则跳过（手动 purge 返回 409）。执行开始前若已测得 `used_bytes > tier quota`，直接拒绝执行（429，`kind=sandbox_workspace_bytes`，中文 detail 提示清理 `/workspace`），**不会启动容器**；执行成功后用 `du -sb /workspace`（失败回退 `du -sk`）重新测量并落库。

**产物生命周期**（每次执行收集后）：按档位写 `expires_at`（free 7d / vip 30d / svip 90d）；写库前先按每 uid 产物配额做 LRU 剪枝（删除对象 + 元数据行），仍不够则**只跳过存不下的产物并记录日志/审计，执行本身仍成功**；被跳过但已上传的对象会立即删除，避免孤儿。artifacts sweeper（默认 3600s）删除过期行、按 tier 配额继续 LRU 驱逐，并做孤儿对账（`ListObjects` 前缀对比 DB：有对象无行 / 有行无对象）；`artifacts.orphanDryRun` 默认只报告不删除。**不实现 MinIO 原生 lifecycle**——它是运维侧兜底（防止控制面长期不可用），权威回收仍是 sweeper。

**管理 API**（`app-admin` → `app-sandbox`，同一 `X-Admin-Token`；角色 viewer 只读 / admin 可写由 app-admin 判定）：

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/internal/admin/storage/overview` | 工作区/产物汇总、按档位配额与 TTL、sweeper 配置 |
| GET | `/internal/admin/storage/workspaces?limit=&sort=` | 每 uid 用量/最后访问/过期时间 |
| POST | `/internal/admin/storage/workspaces/{uid}/purge` | 清空该 uid 工作区（204，占用中 409） |
| GET | `/internal/admin/storage/artifacts?uid=&limit=&sort=` | 产物统计与明细 |
| POST | `/internal/admin/storage/artifacts/purge` | `{uid?, before?}` 条件清理（两者至少一个；返回 `{deleted}`） |

全部响应 snake_case、错误 `{detail}` 中文，写操作落 `sandbox_audit`（`storage.workspace.purge` / `storage.artifact.purge` / `storage.*.sweep`）。

**K8s 限制**：工作区（以及后续包层）需要 **RWX（ReadWriteMany）PVC**；本阶段 **Docker 命名卷是主支持路径**，K8s 侧还需 pool/卷模板配合，尚未验证。单机 Docker 形态下卷由 `createIfNotExists` 自动创建。

### 5.6 管理员预置依赖（包层）与 pip 防护

> 契约/数据模型见 [smart-sandbox.md](smart-sandbox.md) §2/§3/§6/§7；实现位于 `app-go/app-sandbox`（`internal/service/packages.go`、`pipguard.go`、`internal/repo/*_packages.go`），运行镜像与构建脚本见 `deploy/sandbox/`。

沙箱**禁止运行期安装**，依赖只能由管理员预置：

- 运行镜像（`deploy/sandbox/python-hardened.Dockerfile`）删除 pip/setuptools/wheel 与 ensurepip 内置 wheels；`pip`/`pip3` 是 shim（把 argv 追加到 `/workspace/.sandbox/blocked-install.log` 后 exit 1）；site-packages 只读（best effort）；移除 curl/wget；保留 bash/tar/coreutils。
- 管理员在管理台「沙箱 → 依赖管理」执行：解析（dry-run）→ 确认 → 构建包层；包层是共享卷 `sandbox-packages` 下的 `v-<buildId>` 目录，用户沙箱**只读**挂载到 `/opt/sandbox-packages` 并注入 `PYTHONPATH`。
- 包层身份（`layerVolume@v-<buildId>`）参与 lease `specHash`：**新 lease 立即生效，旧 lease 保持原挂载**直到 TTL 释放（管理台可手动释放）。

**管理 API**（`app-admin` → `app-sandbox`，同一 `X-Admin-Token`；viewer 只读 / admin 可写由 app-admin 判定）：

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/internal/admin/packages` | active 包层 + 已安装包 + 包层卷容量 |
| GET | `/internal/admin/packages/events?limit=&source=` | 缺失依赖榜单（`blocked_install`/`import_error`，count 降序） |
| GET | `/internal/admin/packages/jobs?limit=` | 最近解析/安装任务 |
| GET | `/internal/admin/packages/jobs/{id}` | 任务状态/阶段/解析树/日志/错误 |
| POST | `/internal/admin/packages/resolve` | `{specs:[], python?}` → `{job_id}`，dry-run 依赖解析 |
| POST | `/internal/admin/packages/install` | `{specs:[], note?}` → `{job_id}`，构建并激活新包层 |
| POST | `/internal/admin/packages/rollback` | `{build_id}`（兼容 `buildId`）→ `{active:{...}}`，只允许已发布的 install 构建 |

全部响应 snake_case、错误 `{detail}` 中文，写操作落 `sandbox_audit`（action `package.resolve`/`package.install`/`package.rollback`，actor=admin）。spec 校验：1..30 个、每个 ≤200 字符、不以 `-` 开头、不含控制字符/shell 元字符；只允许 wheel（`--only-binary=:all:`）。

**作业流程**（异步有界 worker；install 任务串行；服务重启会把遗留 queued/resolving/installing 置 failed 并给出中文错误）：

1. **resolve**：创建临时构建沙箱（`packages.builderImage`，purpose=`package-build`，**不挂** workspace/包层卷，egress allow-all）→ `python3 -m pip install --dry-run --only-binary=:all: --no-cache-dir --report /tmp/report.json --index-url <pipIndexUrl>` → 经 `runtime.DownloadFile` 取回 report（`report.install[].metadata.name/version`）→ 写入 `resolved_json` 与日志 → 删除构建沙箱。
2. **install**：创建挂载 `sandbox-packages` 卷 `subPath=v-<jobID>`（RW，`/opt/sandbox-packages`）的构建沙箱 → `pip install --target /opt/sandbox-packages --only-binary=:all: ...` → `pip list --format=json --path` 校验请求的依赖确实在包层中 → `du -sb` 测量并强制 `packages.maxLayerBytes`（超限失败）→ 持久化 build=publishing + 激活 `sandbox_package_layer` 单行（`active_build_id`/`active_subpath`/`packages_json`）与 `sandbox_package` 清单 → 删除构建沙箱。失败：任务 failed + 日志，尽力用 helper sandbox 清理 `v-<jobID>`。日志中索引 URL 的凭证会被脱敏，不记录密钥。

**缺失依赖统计（pip guard）**：每次执行前扫描 bash/python 代码中的 pip/pip3/ensurepip/uv/npm install 模式（`blocked_install`）；执行后解析 stderr 的 `ModuleNotFoundError`/`ImportError`（`import_error`），并读取 shim 日志取回被拦截的包名（读后截断，避免复用 lease 重复计数），按 `(name,module,source)` upsert `sandbox_package_event`（count++），module 经 `packages.moduleAliases` 归一化（docx→python-docx、PIL→pillow、yaml→pyyaml、cv2→opencv-python、sklearn→scikit-learn、bs4→beautifulsoup4、pptx→python-pptx、openpyxl、matplotlib 等）。只存聚合计数与样例 uid/purpose/execution_id，**不存用户代码或输出内容**；埋点 best effort，绝不影响执行结果。

**用户沙箱 egress**：`pipGuard.blockPackageIndexEgress=true` 时，用户 sandbox 的网络策略追加 `deny`：`pypi.org`、`files.pythonhosted.org`、`registry.npmjs.org`（构建沙箱豁免，始终 allow）。

**配置**（`app-go/app-sandbox/default.yaml` + `SANDBOX__` env）：`packages.enabled/layerVolume/mountPath/builderImage/pipIndexUrl/maxLayerBytes/builderTimeoutSeconds/workerCount/moduleAliases` 与 `pipGuard.enabled/blockPackageIndexEgress`；compose 侧开关见 `compose/apps.yml` 的 `SANDBOX_RUNTIME_IMAGE` / `SANDBOX_PACKAGES_*` / `SANDBOX_PIP_GUARD_*`。`packages.enabled=false` 时保持旧行为（不挂载包层，读接口返回 `enabled:false`，写接口 503）。

**K8s**：包层与工作区一样需要 **RWX PVC**，本阶段 Docker 命名卷是主支持路径；运行镜像需在节点预置（`deploy/sandbox/build.sh`）。

---

## 六、配置

`app-ts/config/default.yaml`：

```yaml
sandbox:
  enabled: false                 # true 时注册 HttpCodeExecution，否则 run_code 诚实降级
  baseUrl: http://127.0.0.1:9080/internal/sandbox
  apiKey: ""                     # 与 APISIX consumer key / app-sandbox X-API-Key 一致
  timeoutMs: 60000
  pollIntervalMs: 500
```

对应环境变量（loader 的 `SECTION__KEY` 机制）：`SANDBOX__ENABLED` / `SANDBOX__BASE_URL` / `SANDBOX__API_KEY` / `SANDBOX__TIMEOUT_MS` / `SANDBOX__POLL_INTERVAL_MS`。

app-sandbox 侧另有 `SANDBOX__RUNTIME__*`（运行时、镜像、资源上限）、`SANDBOX__QUOTA__*`、`SANDBOX__ADMISSION__*`、`SANDBOX__LEASE__*`、`SANDBOX__PACKAGES__*`（包层/构建器/索引/体积/worker/别名）与 `SANDBOX__PIP_GUARD__*`（埋点与包源 egress 拦截），默认值见 `app-go/app-sandbox/default.yaml`；OpenSandbox 的 `OPENSANDBOX_API_KEY` 两侧必须一致。compose 用户侧开关：`SANDBOX_RUNTIME_IMAGE`（默认 hardened 镜像）、`SANDBOX_PACKAGES_ENABLED` / `_LAYER_VOLUME` / `_BUILDER_IMAGE` / `_PIP_INDEX_URL`、`SANDBOX_PIP_GUARD_ENABLED` / `_BLOCK_EGRESS`。

---

## 七、部署

```bash
# 沙箱三件套已随默认 `docker compose up -d` 启动（app-sandbox + sandbox-tls + opensandbox-server）
# 只需单独补起/重启沙箱时：
docker compose up -d app-sandbox sandbox-tls opensandbox-server

# 生产 K8s
kubectl apply -k deploy/k8s/40-sandbox     # OpenSandbox 控制面/运行时/热池（见该目录 README）
```

单机形态挂载 Docker socket 创建 sibling 沙箱容器，**仅适用于可信单机环境**；多租户生产请使用 K8s 运行时与网络策略。

---

## 八、已知限制

- 产物链路：MinIO 对象链路（execd 收集 → PutObject → 预签名 → TTL/LRU/孤儿对账）已实现并有单测覆盖；真实 execd → MinIO 端到端仍待集成验证，端到端未验证前以产物元数据为准。
- 取消：远端 exec 的取消语义依赖 OpenSandbox，当前以本地取消 + 超时兜底。
- sweeper 的 leader 选举、真实 MySQL DDL、K8s runtime 仍在验证；工作区/产物 sweeper 与 admin storage API 已在单实例 + Docker 命名卷形态验证（单测覆盖），K8s RWX PVC 路径未验证。
- **包构建/安装 API 已实现**：`/internal/admin/packages*`（见 §5.6）由 app-sandbox 提供，app-admin 透传、frontend-admin「依赖管理」页联调可用；硬化运行镜像（`deploy/sandbox/python-hardened.Dockerfile`，移除 pip + shim + 只读 site-packages + 去掉 curl/wget）、`packages.*` / `pipGuard.*` 配置与运行期 pip 埋点/包源 egress 拦截均已落地。
  部署前提：运行镜像需在节点预置（`deploy/sandbox/build.sh`）并由 `SANDBOX_RUNTIME_IMAGE` 指定；5.2/5.3 的禁安装行为以该镜像为前提（若仍用含 pip 的旧镜像，只有代码/stderr 扫描埋点生效，shim 日志与安装拦截不生效）。租约方面包层身份已纳入 `specHash`：切层/回滚后新 lease 生效、旧 lease 到期回收。
- 历史说明：Python 时代的「Mongo `code_executions` 持久化 + Daytona」实现已随 backend 退役，执行记录改由 app-sandbox 承载（本文已按现状重写）。
