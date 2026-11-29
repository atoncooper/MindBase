# 智能沙箱（Smart Sandbox）设计与契约

> 状态：2026-11-28 设计定稿；storage 层（§2/§5.5）与 package layer / pip guard（§3/§4/§6/§7）均已实现。
> 目标：由管理员治理依赖供应链，沙箱禁运行期安装；
> 执行层按 uid 隔离，数据层按 uid 持久化并受 TTL/LRU 配额管理。
> 实现位置：`app-go/app-sandbox`（`internal/service/{packages,pipguard,workspace,lease}.go`、`internal/repo/*`）、
> `deploy/sandbox/`（硬化镜像 + 构建脚本）、`compose/apps.yml`；应用侧行为见 [code-execution.md](code-execution.md) §5。

## 1. 目标

- 沙箱内**禁止 agent 运行期安装**（pip/ensurepip/uv 等）：镜像移除安装器 + 命令 shim +
  包源出口拦截 + 只读 site-packages + 审计。
- 安装只发生在**管理台一键操作**：依赖解析 → 管理员确认 → 构建包层 → 新 lease 生效；
  支持回滚与构建日志。
- 缺失依赖**自动统计**：被拦截的安装尝试、执行 stderr 的 `ModuleNotFoundError` 归并计数，
  管理台按热度查看并一键加入安装。
- 执行层按 uid 隔离（不跨用户复用运行中的容器）；`/workspace` 按 uid 持久（命名卷），
  `code/output` 分目录；跨 lease 可继续读写；TTL/LRU 配额回收。
- MinIO 产物有生命周期：TTL + 每 uid 配额 LRU + 孤儿对账 + MinIO lifecycle 兜底；
  支持“保存到云盘”后提前回收。

## 2. 存储后端（运行期）

| 层 | 后端 | 挂载 | 说明 |
|---|---|---|---|
| 工作区 | Docker 命名卷 `sandbox-ws-{uid}`（K8s: PVC 同名） | `/workspace` RW | 每 uid 一个，跨 lease 持久；容器回收不删卷 |
| 包层 | 命名卷 `sandbox-packages`，按 manifest 版本 `subPath=v-<buildId>` | `/opt/sandbox-packages` RO | 全局共享只读；`PYTHONPATH` 注入；consoles 脚本见 `/opt/sandbox-packages/../bin` 不保证 |
| 产物 | MinIO bucket `sandbox-artifacts` | presigned URL（15min） | key：`sandbox/{uid}/{yyyy}/{mm}/{executionId}/{sha16}-{name}` |

- 运行镜像：`mindbase-sandbox-python:3.12-hardened`（见 §7），内置 **numpy / pandas / matplotlib** 基线（构建期安装、运行期不可装）；构建包层用 stock `python:3.12`（含 pip）。
- 沙箱内目录约定：`/workspace/code`（代码）、`/workspace/analysis/outputs`（产物默认 glob）、
  `/workspace/home`（HOME）；同时创建符号链接 `/code -> /workspace/code`、
  `/output -> /workspace/analysis/outputs`（对 agent/用户文档统一用 `/code`、`/output`）。

## 3. 数据模型（app-sandbox 自有表，GORM AutoMigrate；guard 测试同步）

### sandbox_workspace
```
uid bigint PK, volume_name varchar(63), backend varchar(16) (pvc|host),
state varchar(16) (active|cleanup_pending|empty|failed),
used_bytes bigint, last_access_at datetime(3), last_write_at datetime(3),
expires_at datetime(3), pinned tinyint(1), created_at, updated_at
```

### sandbox_artifact（追加列，Additive AutoMigrate）
```
expires_at datetime(3), pinned tinyint(1), last_access_at datetime(3)
```
key 改为 §2；`deleted_at` 软删（可选新增）。

### sandbox_package_event（缺失依赖统计）
```
id bigint AI, name varchar(128) (distribution，归一化后), module varchar(128),
source varchar(24) (blocked_install|import_error), count int,
first_seen_at, last_seen_at datetime(3), sample_uid bigint, sample_purpose varchar(32),
sample_execution_id varchar(36), UNIQUE(name, module, source)
```

### sandbox_package_build（安装/解析任务）
```
id varchar(36) PK, kind varchar(16) (resolve|install), specs_json text,
status varchar(16) (queued|resolving|installing|published|failed),
stage varchar(32), resolved_json longtext, log_text mediumtext,
volume_subpath varchar(64), python_version varchar(16), created_by varchar(64),
created_at, started_at, finished_at, error varchar(512)
```

### sandbox_package_layer（单行 active manifest）
```
id tinyint PK (=1), active_build_id varchar(36), active_subpath varchar(64),
packages_json longtext, updated_at datetime(3)
```

### sandbox_package（已安装清单，来自 active build 解析结果）
```
name varchar(128) PK, version varchar(64), size_bytes bigint, source varchar(32),
installed_at datetime(3), build_id varchar(36)
```

## 3.5 空闲沙箱保留（idle keep-alive）

- `lease.idleKeepAlive=true`（默认开启）时，ready/idle 沙箱**不会因为没人使用而按 TTL 回收**：
  sweeper 在到期前自动续租 DB lease 与 runtime sandbox TTL，用户下次提问可直接复用热沙箱。
- 续租使用 `LeaseRepo.Extend`，即使服务短暂停机导致已过期，重启后也会把 idle 沙箱复活；
  busy/creating/failed 仍走正常生命周期。
- 空闲保留会占用用户并发额度；当用户需要**不同 spec**（不同项目/用途/包层）且额度已满时，
  Acquire 会淘汰最久未使用的 idle 沙箱（`idle_evict`），避免用户被自己的旧空闲沙箱锁死。
- 关闭：`SANDBOX__LEASE__IDLE_KEEP_ALIVE=false`。

## 4. app-sandbox 管理 API（`/internal/admin` 组，token 鉴权，全部审计）

已有 `/internal/admin/overview|executions|leases|quota|audit|config` 之外新增（实际实现路径均带 `/internal` 前缀，
app-admin 经 `/api/sandbox/*` 透传）：

| 方法 | 路径 | 角色 | 说明 |
|---|---|---|---|
| GET | /internal/admin/packages | viewer+ | active build + 已安装包列表 + 包层状态 |
| GET | /internal/admin/packages/events?limit=&source= | viewer+ | 缺失依赖统计（按 count desc） |
| POST | /internal/admin/packages/resolve | admin | body {specs:[string], python?} → {job_id}；dry-run 依赖解析 |
| POST | /internal/admin/packages/install | admin | body {specs:[string], note?} → {job_id}；构建新包层并激活 |
| GET | /internal/admin/packages/jobs/{id} | viewer+ | 任务状态/阶段/日志/解析结果 |
| GET | /internal/admin/packages/jobs?limit= | viewer+ | 最近任务 |
| GET | /internal/admin/packages/search?q=&limit= | viewer+ | PyPI 包名搜索（安装弹窗）：前缀优先→子串，大小写不敏感，剔除含 `--` 的名字；q 2..64 字符，limit 1..20 → `{items:[{name}], query, total, index_ready}` |
| GET | /internal/admin/packages/versions?name= | viewer+ | 可安装版本（PyPI JSON API）：`{name, latest_version, summary, versions}`，版本倒序（非预发布优先）、跳过无文件 release、最多 100 条 |
| POST | /internal/admin/packages/rollback | admin | body {build_id}（兼容前端 `buildId`）→ 激活历史 build，返回 {active} |
| GET | /internal/admin/storage/overview | viewer+ | 工作区+产物汇总（总量/配额/临期/驱逐） |
| GET | /internal/admin/storage/workspaces?limit=&sort= | viewer+ | 每 uid 工作区用量/最后访问/过期时间 |
| POST | /internal/admin/storage/workspaces/{uid}/purge | admin | 清空该 uid 工作区文件 |
| GET | /internal/admin/storage/artifacts?uid=&limit= | viewer+ | 产物统计/明细 |
| POST | /internal/admin/storage/artifacts/purge | admin | body {uid?, before?}；按条件清理 |
| GET | /internal/admin/console/targets?limit= | admin | 运维终端可连接沙箱：仅活跃租约（ready/idle/busy）且 runtime_id 非空，newest first；limit 1..100 默认 50 → `{items:[{lease_id,uid,project_id,purpose,state,runtime_id,created_at,expires_at,last_used_at}]}` |
| POST | /internal/admin/console/exec | admin | body `{lease_id, command, timeout_seconds?}` → `{lease_id,runtime_id,command,stdout,stderr,exit_code,timed_out,duration_ms,truncated}`；command 1..8192 bytes，timeout 1..30s（默认 15），stdout/stderr 各截断 64 KiB |

统一响应 snake_case；错误 `{detail}` 中文；写操作落 `sandbox_audit`（action `package.*`/`storage.*`/`console.exec`，actor=admin）。

**运维终端（ADMIN ONLY，2026-11-29）**：管理台可连接一个活跃租约，在其运行时沙箱内执行
shell 命令（`runtime.Exec(language="bash")`）。**无 PTY**：浏览器一次请求发一条命令，
由控制层返回捕获的 stdout/stderr/exit_code/timed_out/duration_ms/truncated，前端渲染为终端
历史。安全与边界：

- 目标只来自**活跃租约**（ready/idle/busy，且 runtime_id 非空）；creating 尚无运行时、
  releasing/terminated/failed 正在回收，均不可连接。
- command 去空白后 1..8192 bytes；timeout 缺省 15s、硬上限 30s；输出每条流上限 **64 KiB**
  （`truncated=true` 表示被截断，不落完整输出到审计）。
- 每次执行（含超时/运行时失败）best-effort 落 `sandbox_audit`：action=`console.exec`、
  target=lease、actor=`admin`、detail=`runtime=<id> exit=<code> cmd=<命令前 300 字符>`；
  审计写失败只记日志，不改变命令结果。
- 租约不存在 → 404；戳到非活跃状态 / 无 runtime_id → 409；runtime 执行失败 → 502。
- 仅在租约有效期内可用（沙箱随 TTL 回收）；命令以管理员身份在用户沙箱内运行，属高敏操作，
  故 app-admin 侧两个端点都要求 admin 角色（viewer 403 且不打上游）。

## 5. app-admin / frontend-admin

- app-admin 新增 `sandbox` 代理方法（client.go）与路由：`/api/sandbox/packages*`、
  `/api/sandbox/storage*`；viewer 只读，admin 写；操作审计 `admin_audit`。
  依赖安装弹窗走 `GET /api/sandbox/packages/search?q=` → `GET /api/sandbox/packages/versions?name=` →
  resolve/install；代理只透传 q/limit/name 白名单参数与上游 4xx `{detail}`，不重复校验。
- frontend-admin 新增「沙箱」页（或扩展已有 /sandbox 页）两个 Tab：
  - 依赖管理：active 包列表、缺失依赖榜单（次数/来源/样例）、解析预览（依赖树/体积/冲突）、
    一键安装（进度/日志）、历史任务、回滚。
  - 存储管理：工作区用量/临期/回收、产物统计/清理、配额与策略说明。
- 页面不手敲命令；安装输入仅包名/版本约束（spec 字符串），依赖由后端解析。
- 角色：viewer 只读；admin 安装/回滚/清理。

## 6. agent 行为与防护

- 运行镜像移除 pip/setuptools/ensurepip 安装器；`pip/pip3` 替换为 shim：
  写 `/workspace/.sandbox/blocked-install.log`（含 argv）后 exit 1；
  `python -m pip/ensurepip` 不可用；site-packages chmod 只读。
- egress 默认 deny + 仅放行业务需要的域名；禁止 pypi.org/files.pythonhosted.org/registry.npmjs.org。
- app-sandbox 在每次执行后：
  1) 扫描 bash/python 代码中的 pip/ensurepip/uv 安装尝试（记录 blocked_install）；
  2) 解析 stderr `ModuleNotFoundError: No module named 'x'`（记录 import_error）；
  3) 归并 upsert `sandbox_package_event`（name 缺失时用 module→distribution alias 表，未知 name=module）。
- run_code/sandbox_bash 错误文案补充：依赖未预装 → 明确告知用户“缺少依赖 X，已上报管理员”，
  不要反复尝试安装或伪造结果（app-ts prompt/工具输出负责）。
- 管理员安装后：新 lease 挂新包层立即生效；旧 lease 不变（提供“回收旧 lease”可选操作）。

## 7. 镜像与部署

- `deploy/sandbox/python-hardened.Dockerfile`（已实现）：`python:3.12` → 删除 pip/setuptools/wheel 与
  ensurepip 内置 wheels，`pip`/`pip3` 写 shim（argv 追加到 `/workspace/.sandbox/blocked-install.log` 后 exit 1），
  `chmod -R a-w /usr/local/lib/python3.12/site-packages`（best effort），移除 curl/wget，保留 bash/tar/coreutils
  （`du`/`find` 供包层测量与清理）；镜像 tag 由 compose/env（`SANDBOX_RUNTIME_IMAGE`）指定，构建见
  `deploy/sandbox/build.sh`。
- app-sandbox 配置：
  ```yaml
  runtime:
    image: mindbase-sandbox-python:3.12-hardened
    volumes: { workspace: true, packageLayer: true }
  workspace:
    backend: pvc            # pvc | host
    volumePrefix: sandbox-ws-
    quota: { freeBytes: 209715200, vipBytes: 2147483648, svipBytes: 10737418240 }
    ttlSeconds: 2592000     # 30d 空闲
    sweepIntervalSeconds: 900
  packages:
    enabled: true              # false = 不挂载包层、管理写接口 503（旧行为）
    layerVolume: sandbox-packages
    mountPath: /opt/sandbox-packages
    builderImage: python:3.12  # 必须含 pip；构建沙箱 egress allow-all
    # 仅 builder 使用的可选 HTTP(S) 代理（pip 下载）。Docker Desktop 强制容器
    # 走宿主代理时填 http://host.docker.internal:<port>；为空=直连。
    builderProxy: ""
    pipIndexUrl: https://mirrors.aliyun.com/pypi/simple
    maxLayerBytes: 2147483648
    builderTimeoutSeconds: 600
    workerCount: 2             # install 任务另有串行锁
    moduleAliases: { docx: python-docx, PIL: pillow, yaml: pyyaml, cv2: opencv-python,
                     sklearn: scikit-learn, bs4: beautifulsoup4, pptx: python-pptx }
    # 管理台「安装依赖」搜索（§11）：PEP 691 JSON simple 索引 + 版本 API。
    searchIndexUrl: https://pypi.org/simple/
    searchCachePath: /tmp/mindbase-pypi-index.txt   # 一行一个包名，mtime=TTL 锚点
    searchIndexTtlSeconds: 86400
    searchTimeoutSeconds: 120
    searchProxy: ""            # 语义同 builderProxy（空=直连）
  pipGuard:
    enabled: true
    blockPackageIndexEgress: true   # 用户沙箱 deny pypi/files.pythonhosted/npm registry
  artifacts:
    ttlByTier: { free: 604800, vip: 2592000, svip: 7776000 }
    quotaByTier: { free: 209715200, vip: 2147483648, svip: 10737418240 }
    sweepIntervalSeconds: 3600
    orphanDryRun: true
  ```
- K8s：包层/工作区用 RWX PVC（或 pool 镜像内烘焙），本阶段 Docker 完整支持，K8s 文档标注限制。
- 首次启动需宿主预置 hardened 镜像；提供 `deploy/sandbox/build.sh`。

## 8. 验收

- `go build/test` app-sandbox/app-admin 全绿；frontend-admin build 通过；app-ts 类型/单测通过。
- 运行时：新 lease 挂载 `/workspace` 命名卷，重启执行后文件仍在；包层安装后新 lease 可 import；
  沙箱内 pip 被拒绝且事件表 +1；管理台可见并一键安装；产物过期后 sweeper 删除对象与行。

## 9. 实施记录（2026-11-28，package layer + pip guard）

- 表：`sandbox_package` / `sandbox_package_build` / `sandbox_package_layer`（单行 id=1）/
  `sandbox_package_event` 已加入 `internal/db` 的 `OwnedModels`（additive AutoMigrate；guard 测试同步）。
  相比 §3 草案，layer 行额外持久化 `python_version/specs_json/total_size_bytes` 以支撑管理台展示。
- 作业：`PackageService`（有界 worker、install 串行、重启把 queued/resolving/installing 置 failed）跑在
  `purpose=package-build` 的临时沙箱里（不挂 workspace/包层，除 install 的 RW `v-<jobID>` 挂载）；
  resolve 用 `pip --dry-run --report` + `runtime.DownloadFile`；install 用 `--target` + `pip list` 校验 +
  `du -sb` 强制 `maxLayerBytes`；失败尽力用 helper sandbox 清理 subPath。日志中的索引 URL 凭证已脱敏。
- 运行期：`LeaseManager` 经 `PackageLayerProvider` 读取 active subPath，给非构建沙箱追加
  只读 `sandbox-packages` 挂载与 `PYTHONPATH`，并把 `layerVolume@subPath` 纳入 `specHash`；
  `pipGuard.blockPackageIndexEgress` 在用户沙箱网络策略追加 deny（构建沙箱豁免）。
- 埋点：`PipGuard` 在每次 Exec 前后扫描代码/命令与 stderr，读取并截断 shim 日志，按
  `(name,module,source)` upsert；best effort，不影响执行结果，不存用户代码/输出。
- 镜像：`deploy/sandbox/python-hardened.Dockerfile`（去 pip/ensurepip、pip shim、只读 site-packages、
  去 curl/wget）+ `deploy/sandbox/build.sh`（构建 + 冒烟：`python -m pip` 不可用、`pip install` 被拒并写日志）。
- 测试：`app-go/app-sandbox/tests/{packages,pipguard,admin_packages,config_packages}_test.go`
  （fake runtime 脚本化 Exec/DownloadFile，无外网）；`go build/test/vet/gofmt` 全绿。

## 10. 已知限制与运维注意（2026-11-28 实施后）

- **Windows Docker Desktop 临时端口**：OpenSandbox egress sidecar 需要分配宿主端口；Hyper-V 保留端口段
  偶发导致 `bind: An attempt was made to access a socket...`。`deploy/docker/opensandbox/config.toml` 已把
  `port_range` 收到 40000–48000（避开常见 50000+ 保留段）；如宿主仍冲突，用
  `netsh interface ipv4 show excludedportrange protocol=tcp` 选空闲段后覆盖配置。
- **大依赖安装的 execd 长流**：builder 安装大包（如 pandas+matplotlib）时 pip 下载耗时较长，
  本地/慢速 egress 下偶发 `execd stream ended without execution_complete`（任务失败并保留日志）。
  常用科学栈已烘焙进硬化镜像；其余大包建议用快镜像源或拆分安装，构建任务可重试。
- **旧 lease 不热更新**：镜像/包层版本进入 `specHash`，切换后新 lease 生效；旧 lease 到期或管理台释放后
  才换新环境。需要立即生效时在管理台回收对应 lease。
- **包层回滚不删除旧 subPath**：`sandbox-packages` 卷中历史 `v-<buildId>` 目录会保留（可回滚），
  需要时手工/运维清理；`maxLayerBytes` 只约束单次构建体积。
- **构建依赖外网**：install/resolve 的 builder 沙箱需要能访问 `packages.pipIndexUrl`；镜像源不可达时
  管理台任务失败并保留日志，不会回落到用户沙箱安装。
- **K8s 未验证**：Docker 命名卷路径完整验证；K8s 需要 RWX PVC（包层/工作区）并调整 pool/values，
  当前以 Docker 单机为主支持路径。
- **遗留产物**：TTL 上线前写入的 artifact 行 `expires_at IS NULL`，sweeper 首轮会按 free TTL 回填
  （从 created_at 起算），随后按正常 TTL/LRU 回收。
- **产物双份**：`/output` 工作区卷与 MinIO 导出各一份；配额/TTL 两套独立计算（见 §5.5），
  需要一体化计费时再统一口径。


- **builder 长命令与出口代理**：resolve/install 的 pip 命令改为“后台启动 + 轮询退出码/日志”，
  避免 execd 长流提前结束（`execd stream ended without execution_complete`）；失败信息会保留
  pip 真实输出，SSL/代理类错误会额外提示检查沙箱出口网络/Docker Desktop 代理。
  Docker Desktop 若在 Settings → Resources → Proxies 配了手动代理且代理未运行，所有容器
  （包括 builder）访问 HTTPS 都会 `SSL: UNEXPECTED_EOF_WHILE_READING`；修复方式：启动该代理，
  或关闭 Docker Desktop 手动代理（推荐直连），或设置
  `SANDBOX_PACKAGES_BUILDER_PROXY=http://host.docker.internal:<port>`。
- **单包体积**：安装完成后按每个发行版 `dist-info/RECORD` 汇总文件字节数，写入已安装包清单与
  active layer manifest（不依赖 `du` 的整层值）。

## 11. 管理台依赖搜索索引与出口（2026-11-29）

管理台「安装依赖」不再要求管理员手敲 pip spec：输入关键字 → 选包 → 选版本 → resolve/install。搜索与版本查询由 app-sandbox 提供，管理前端不直接出网。

- **索引来源与格式**：`packages.searchIndexUrl`（默认 `https://pypi.org/simple/`）以
  `Accept: application/vnd.pypi.simple.v1+json`（PEP 691）拉取，流式解析
  `{"projects":[{"name":"..."}]}`，只保留合法包名；单个索引下载上限 64 MiB / 200 万个项目。
- **缓存**：内存一份 + `packages.searchCachePath` 持久化（一行一个包名，临时文件 + rename 原子写）。
  文件 mtime 即 TTL 锚点（`searchIndexTtlSeconds`，默认 24h）；重启后若缓存仍新鲜则直接复用，不再下载。
  首次搜索同步加载（受 `searchTimeoutSeconds` 约束），并发搜索共享同一次加载（正在加载则等待；
  请求 ctx 结束则返回可读错误）。
- **过滤规则**：大小写不敏感；前缀命中排在前、子串命中在后，组内按字典序；按 PEP 503 归一化去重；
  剔除含 `--` 的名字；`limit` 1..20（默认 20）。搜索本身不再逐条请求 PyPI。
- **版本查询**：`GET {searchIndexUrl 的 scheme://host}/pypi/{url.PathEscape(name)}/json`
  （默认即 `https://pypi.org/pypi/{name}/json`；从 searchIndexUrl 推导，便于镜像/测试同源）；
  解析 `info.name/version/summary` 与 `releases` 键，跳过无文件的 release，按类 semver 比较器倒序
  （数字段逐段比较；同数字段时 正式版 > rc > beta > alpha > dev，post 版最高），最多返回 100 条；
  成功结果进程内缓存 5 分钟。包名校验 `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`。
- **出口与错误**：`packages.searchProxy` 复刻 `builderProxy` 语义（显式 HTTP(S) 代理，空=直连，不读环境变量）；
  索引/版本接口不可达、超时、非 2xx 或响应不可解析时，`search` 返回 503 + 中文可操作提示
  （「包索引不可用，请检查沙箱出口网络/代理」等），`versions` 对未知包返回 404「包 X 不存在」；
  路由层错误仍是 `{detail}` 中文。环境变量：
  `SANDBOX__PACKAGES__SEARCH_INDEX_URL` / `SANDBOX__PACKAGES__SEARCH_CACHE_PATH` /
  `SANDBOX__PACKAGES__SEARCH_INDEX_TTL_SECONDS` / `SANDBOX__PACKAGES__SEARCH_TIMEOUT_SECONDS` /
  `SANDBOX__PACKAGES__SEARCH_PROXY`。
- **测试**：`app-go/app-sandbox/tests/packages_search_test.go`（httptest 伪造 PEP 691 索引与 PyPI JSON，
  覆盖过滤/前缀/limit/去重、磁盘缓存复用、版本排序、非法输入与 5xx 映射）；
  `app-go/app-admin/tests/sandbox_package_search_test.go`（代理参数白名单、body 透传、400 回显、5xx→502）。
- **增量安装**：每次安装会先把当前 active 层复制到新 subPath（builder 以只读方式挂载旧层），
  再在其上 pip 安装本次所选包；因此“已安装包”是累积集合，不会被最近一次安装覆盖。回滚仍可切回
  历史完整快照。

