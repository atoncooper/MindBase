# app-cloud 全量接口覆盖审计：74 条 HTTP 路由 × 测试深度 × JMeter 实测

> **审计对象**：`app-go/app-cloud` 已注册的全部 app-cloud HTTP 路由（method+path），**74 条**。
> **权威清单**：`app-go/app-cloud/tests/route_inventory_test.go` 的 `routeManifest`（74 条 = health 1 + metrics 1 + public share 3 + internal 19 + owner 50；owner 50 = 42 `/cloud/*` + 8 `/workspaces/*`）。`TestRouteInventoryMatchesManifest` 将运行时 `router.New` 注册表与此清单逐条比对；`TestRouteCountArithmetic` 钉死 1/1/3/19/50 拆分。
> **证据来源（只读磁盘）**：上述 manifest、`app-go/app-cloud/tests/*_test.go`（尤其 `route_contract_test.go`、`happy_*`）、`internal/router/admin_review_test.go`；`app-go/app-cloud/bench/results/{load-20x60,stress-100x120,concurrency-30x3-12x1,media-10102,journey-10101}/results.jtl` 与 `summary.txt`；`bench/README.md` 仅作背景交叉核对。
> **审计日期**：2026-12-21（+08:00）。结果目录被 `bench/.gitignore` 忽略，仅在当前工作区磁盘存在；重跑/清理后引用请以同路径新产物为准。
> **范围声明**：本文件只新增 `app-go/app-cloud/ROUTE_COVERAGE.md`，未改 `bench/README.md`、`README.md`、测试或压测脚本。

## 1. 顶部结论与口径

### 1.1 一句话结论

- **HTTP 测试覆盖 74/74**：每条 manifest 路由都至少被真实 Gin 路由/中间件链上的契约或门控测试命中；其中 **64 条**有 `HTTP-全链路` 函数级/副作用断言，**8 条**只有 `HTTP-功能(假端口)`（真实 handler + 内存端口/fake），**2 条**（`GET /health`、`GET /metrics`）只有 `HTTP-契约/门控`（状态 + 响应形状）。**没有“零 HTTP 测试”的路由。**
- **JMeter 覆盖 50/74（67.6%）**：**load/stress/concurrency 统计性压测覆盖 9 条**；**仅 media/journey 单次功能实测 41 条**；**未压测 24 条**（`/metrics` 1 + owner AI 端点 3 + `hls/retry` 1 + internal 19）。
- **只有 9 条路由有统计性负载数据**（load/stress/concurrency，n=90–72,237 的样本分布）；其余 41 条覆盖路由的 JMeter 数据来自 1 线程×1 loop 的单次功能走查（每个 label 通常 n=1；仅 HLS poll 同一轮询 4 次），**只能当“实测功能延迟”，不能当 p95/吞吐/SLA**。24 条无任何 JMeter 数据。
- **load 与 concurrency 通过；stress 最新结果 analyzer 判 FAIL**：72,237 样本 0 error、602.28 req/s、overall p95 386ms，但 `GET /cloud/search` **p95 3690ms > 3000ms label SLO**（p99 5147ms、max 7543ms），不能称“stress 全绿”。media（43/43）、journey（163/163）通过。
- **测试/静态检查（本次审计期间实测）**：`go test ./... -count=1`（Go 1.25.0，2026-12-21 23:04 起）共 **218** 个顶层 `Test*`：**216 PASS、2 SKIP、0 FAIL**；其中 `app-cloud/tests` 包 **168 PASS / 0 SKIP / 0 FAIL**（含两个真实 ffmpeg HLS 测试，确已执行并 PASS）。2 个 SKIP 是 `internal/infra/db` 的 `TestMigrateIdempotentAgainstRealMySQL`、`TestMigrateWidensLegacyExtractionCodeAgainstRealMySQL`，原因均为 `APPCLOUD_TEST_MYSQL_DSN not set`。`go vet ./...` 退出码 0（干净）。
- **深度分布（唯一主深度，和=74）**：`HTTP-全链路` **64** + `HTTP-功能(假端口)` **8** + `HTTP-契约/门控` **2** = **74**。JMeter 分布：统计性负载 **9** + 仅单次功能 **41** + 未压测 **24** = **74**。

### 1.2 HTTP 测试深度定义（按实际断言归类，不按测试文件名）

| 深度 | 含义 | 判定依据（本次审计所见） | 路由数 | 路由范围 |
|---|---|---|---:|---|
| **A** `HTTP-全链路` | 真实 `router.New` + 真实生产 handler/service + 真实-ish 状态（内存 SQLite、经真实 MinIO SDK 的 in-process fake S3、miniredis、httptest pay stub）；断言 2xx 状态 + 响应 JSON 字段 + DB/S3 等副作用 | 走 `newCloudEnv` harness 的 happy_* / HLS / 内部文件等测试；真实 ffmpeg 的 HLS 测试也在此列（skip 条件为 ffmpeg/ffprobe 不存在） | 64 | public 3；owner 47；internal 14 |
| **B** `HTTP-功能(假端口)` | 真实 Gin 路由/中间件 + 真实 handler，但核心读取/AI 端口注入内存 fake；断言功能成功响应体、边界与错误映射（非仅门控） | AI owner summary/similar/semantic（`newAIRouter` + fake file catalog/summary store/search client）；internal summary/similar；document-text（fake reader + 挂真实 `/internal/cloud` 中间件）；KG documents/document（fake KG reader） | 8 | owner 3；internal 5 |
| **C** `HTTP-契约/门控` | 只断言状态码/响应形状/门控（含 401/403/404/503 矩阵）；无业务成功态深度断言 | `GET /health`：200 + `status=ok/service=app-cloud`；`GET /metrics`：200 + Content-Type + Prometheus 文本形状 | 2 | health 1；metrics 1 |

**通用门控测试简称（表内使用；均为精确函数名）**

| 简称 | 精确测试函数 | 覆盖范围 |
|---|---|---|
| PR | `TestProtectedRoutesRejectMissingOrInvalidUID` | 50 条 owner 路由：缺失/非法/0/负数/浮点 `X-Uid` → 401（逐路由 subtest） |
| PV | `TestProtectedRoutesReachableWithValidUID` | 50 条 owner 路由：真实 `newCloudEnv` 空盘驱动，逐路由断言约定状态/错误 detail（多为 404/422，不是 happy path） |
| IG | `TestInternalRoutesRequireApiKeyAndUID` | 14 条 `/internal/cloud/*` M2M 路由：未配 key 503、缺/错 apikey 401、缺/非法 uid 422、apikey/Bearer 对称 + 约定 handler 契约 |
| SC | `TestPublicShareRoutesContract` | 3 条 `/cloud/s/*` 公开路由：无 X-Uid 也可达、未知 token 404、attest 422/412、access 前置设备证明 412 |
| MC | `TestMinioEventWebhookContract` | `POST /internal/cloud/minio/events`：未配置 token 503、401、400、非 multipart/未知 session no-op、幂等 |
| OA | `TestOrphanAdminContract` | 2 条 orphan 路由：503/401 门控 + fake S3/DB 功能断言 |
| RC | `TestReconcileEndpointContract` | reconcile：uid 422 门控 + fake S3/DB 对账报表断言 |
| ARC | `TestAdminReviewPreviewContract` | admin-review 预览：503/401/422/404 契约（另有 `internal/router` 的 `TestAdminReviewFailsClosedWithoutToken`、`TestAdminReviewRejectsWrongToken`） |
| HM | `TestHealthAndMetricsContract` | `/health` 与 `/metrics` 状态/形状 |

### 1.3 JMeter 口径与区分（务必先读）

- **统计性负载仅是 load / stress / concurrency**：`load-20x60`（20 线程、58.38s 窗口，加权读混流 + 空根文件夹 create/delete）、`stress-100x120`（100 线程、119.94s，只读 ramp）、`concurrency-30x3-12x1`（30 线程×3 轮 quota stampede + 12 线程×1 轮 upload-init cap race，0.82s）。这三组有可引用的 `n`、`err`、`p50/p95/p99`；但仍是**本机单实例、无网关/无 AI/无真实 app-pay** 的结果。
- **单次功能实测是 media / journey**：`media-10102`（1 线程×1 loop，两条并行链路：MP4 与 text 各一套上传→raw→preview→HLS→purge，23 样本；仅 HLS poll 重复 4 次）与 `journey-10101`（1 线程×1 loop 顺序 80 步，80 样本，80 个 label 全部 n=1）。**任何 n=1 的值只是该次单样本延迟**；表里写 “12ms (单次 n=1/0err/200:1)”，**不给出 p95 含义**。HLS poll 的 4 次来自同一轮询循环（同一请求重复），也不是并发分位数。
- **非 app-cloud 路由的 JMeter 标签不计入路由覆盖**：`PUT presigned chunk (media video/doc)`、`GET presigned raw URL (media download/doc)`、`GET HLS playlist (media)`、`GET HLS first segment (media)`（media 共 6 个）以及 journey 的 4 个 `PUT presigned chunk (…)`、`GET presigned share URL (journey)`、`GET presigned ref URL (journey)`（共 6 个）。它们走 MinIO 数据面（JSR223 真实字节，JTL 的 URL 为 null），单独列于 4.2/4.3，不混入 74 行。
- **错误语义**：JTL `success=false` 才是 error。concurrency 的 7×429 与 journey 的 1×403/2×404 均用 JMeter Ignore Status 断言，记录为 `success=true`，所以“0 errors”不等于“没有拒绝/无 4xx”。
- **所有数字均从当前 `results.jtl` 重算并与 `summary.txt` 逐 label 交叉核对**：样本数、errors、codes 一致；per-label p50/p95/p99 用 nearest-rank 与 summary 对齐；overall p95/p99/吞吐引用 summary 的 SLO 行/窗口。README 仅作参照，不作为数值来源。

### 1.4 环境与时间窗（结果解释边界）

- **时间窗（+08:00，由 JTL `timeStamp` 换算）**：concurrency `21:47:01.623–21:47:02.446`（0.82s）；load `21:47:22.488–21:48:20.869`（58.38s）；stress `21:56:26.855–21:58:26.794`（119.94s）；media `22:39:42.570–22:39:46.710`（4.14s）；journey `22:47:32.746–22:47:37.240`（4.49s）。
- **环境（README 记录 + summary/JTL 互证）**：隔离本机栈；app-cloud 直连 `http://127.0.0.1:18007`（**不经 APISIX/OpenResty**，plan 自带 `X-Uid`）；MySQL `127.0.0.1:3307` `mind_base`；MinIO `127.0.0.1:19000` bucket `drive-videos`；Redis `16379`；会员/额度用 pay stub `18098`（HTTP 200 的 FREE/额度目录）；HLS 启用且 ffmpeg 在 PATH；`APPCLOUD__PIPELINE__ENABLED=false`、`MONGO__URI=""`（pipeline 关、无 Mongo）；JMeter 5.6.3 + Java 21、Python 3.12。
- **因此不覆盖**：APISIX forward-auth/key-auth/限流、OpenResty 前缀/HLS token cookie 播放、真实 app-ts AI（embedding/semantic/summary/RAG）、真实 Mongo、真实 app-pay 会员态、浏览器 HLS.js/MSE/ABR/Range、真实 MinIO 集群/多实例、生产数据规模。load/stress 使用种子 uids 10001–10100（每 uid 1 个 perf 文件夹 100 文件 + 10 根文件 + 10 回收站文件），media/journey 用专用空 uid 10102/10101。
- **结果目录 git-ignored**：`results/` 在 `bench/.gitignore` 中；当前磁盘快照不代表长期可复现产物，代码/清单/脚本变更后需重跑后再引用。

### 1.5 测试套件核对（本次实测，补充 lead 汇总）

| 项 | 结果 |
|---|---|
| manifest | 74 条 method+path，无重复；`health 1 / metrics 1 / public 3 / internal 19 / owner 50` |
| `route_inventory_test.go` | `TestRouteInventoryMatchesManifest` + `TestRouteCountArithmetic` 守护 74 与拆分 |
| `go test ./... -count=1` | 218 顶层 `Test*` → 216 PASS / 2 SKIP / 0 FAIL；`tests` 包 168 PASS / 0 SKIP / 0 FAIL；`internal/infra/db` 2 个真实 MySQL 迁移守卫因 `APPCLOUD_TEST_MYSQL_DSN` 未设置而 SKIP（非路由/HTTP 覆盖） |
| HLS | `TestHLSEnabledWatchLifecycleHTTP` 与 `TestHLSFailureUnsupportedAndOwnershipHTTP` 依赖 ffmpeg/ffprobe（缺失会 `t.Skip`）；本次 0 SKIP → 真实 ffmpeg 路径确实执行且 PASS |
| `go vet ./...` | exit 0，无输出 |
| 测试文件数量 | `tests` 目录 43 个 `_test.go` 文件（含 helper 文件；全 app-cloud 54 个）；218 为全部 `func Test[A-Z]` 顶层函数，不含 `testPNG/testOCRClient/testSummaryConfig` 三个小写 helper |

## 2. 汇总数字（可机检）

### 2.1 路由拆分（manifest）

| 分组 | 路由数 | 其中 A 全链路 | 其中 B 功能-假端口 | 其中 C 契约/门控 |
|---|---:|---:|---:|---:|
| health | 1 | 0 | 0 | 1 |
| metrics | 1 | 0 | 0 | 1 |
| public share (`/cloud/s/*`) | 3 | 3 | 0 | 0 |
| internal (`/internal/cloud/*`) | 19 | 14 | 5 | 0 |
| owner — `/cloud/*` | 42 | 39 | 3 | 0 |
| owner — `/workspaces/*` | 8 | 8 | 0 | 0 |
| owner 小计 | 50 | 47 | 3 | 0 |
| **合计** | **74** | **64** | **8** | **2** |

> owner `/cloud/*` 42 条中 3 条 B 是 `GET /cloud/search/semantic`、`GET /cloud/video/:upload_uuid/summary`、`GET /cloud/video/:upload_uuid/similar`；workspaces 8 条全 A，故 owner A=39+8=47、B=3。

### 2.2 JMeter 覆盖（唯一归类，和=74）

| 分组 | load/stress/concurrency 有统计负载 | 仅 media/journey 单次 | 未压测 | 合计 |
|---|---:|---:|---:|---:|
| health | 1 | 0 | 0 | 1 |
| metrics | 0 | 0 | 1 | 1 |
| public share | 0 | 3 | 0 | 3 |
| owner `/cloud/*` | 8 | 30 | 4 | 42 |
| owner `/workspaces/*` | 0 | 8 | 0 | 8 |
| internal | 0 | 0 | 19 | 19 |
| **合计** | **9** | **41** | **24** | **74** |

**9 条有统计性负载的路由**（load/stress 读混流 + concurrency）：`GET /health`、`GET /cloud/folders`、`POST /cloud/folders`、`DELETE /cloud/folders/:folder_id`、`GET /cloud/videos`、`GET /cloud/quota`、`GET /cloud/trash`、`GET /cloud/search`、`POST /cloud/upload/init`。按域：`probe` 1（health）；`owner-files` 6（GET/POST/DELETE folders、GET videos、GET quota、GET search）；`owner-trash` 1（GET trash）；`owner-upload` 1（POST upload/init）。

### 2.3 未压测 24 条（分组/原因；全部为“未压测”，不是“无测试”）

| 原因组 | 数量 | 路由（精确 method+path） | 未压测原因 | HTTP 测试实际上有多深 |
|---|---:|---|---|---|
| 探针 | 1 | `GET /metrics` | Prometheus 集群内抓取路径，bench 计划不抓取；仅契约/形状 | **C**：仅 200/Content-Type/文本形状 |
| owner AI 能力 | 3 | `GET /cloud/video/:upload_uuid/summary`；`GET /cloud/video/:upload_uuid/similar`；`GET /cloud/search/semantic` | 需 Summary/Search 能力 + app-ts（语义索引/摘要）；bench 关闭 AI/Mongo | **B**：假端口功能测试（真实 handler + fake catalog/store/search client） |
| HLS 重试 | 1 | `POST /cloud/video/:upload_uuid/hls/retry` | 需构造 HLS 失败/重试夹具；media 只跑成功观看路径 | **A**：真实 ffmpeg 测试覆盖 ready 强制重打包、坏源失败重试、unsupported、跨用户 404、token 撤销 |
| internal M2M（14 条） | 14 | `GET /internal/cloud/summary`、`GET /internal/cloud/similar`、`GET /internal/cloud/document-text`、`GET /internal/cloud/kg/documents`、`GET /internal/cloud/kg/document`、`POST /internal/cloud/folders`、`GET /internal/cloud/folders`、`POST /internal/cloud/files`、`GET /internal/cloud/files`、`GET /internal/cloud/files/:upload_uuid`、`PUT /internal/cloud/files/:upload_uuid`、`DELETE /internal/cloud/files/:upload_uuid`、`POST /internal/cloud/avatar`、`GET /internal/cloud/avatar` | 内网 M2M（`apikey`+`?uid=`），bench 无内网凭证且不覆盖 `/internal`；summary/similar/document-text/KG 还依赖 AI/Mongo | 9 条 **A**（folders/files/avatar 全链路）；5 条 **B**（summary/similar/document-text/KG 用 fake 端口） |
| internal ops/admin（5 条） | 5 | `POST /internal/cloud/minio/events`、`GET /internal/cloud/orphans`、`POST /internal/cloud/orphans/delete`、`GET /internal/cloud/reconcile`、`GET /internal/cloud/admin-review/shares/:share_id/files/:file_id/preview` | 运维/管理面（event Bearer / review Bearer / `?uid=`），bench 不覆盖 `/internal` 且无对应 token | 5 条均 **A**（fake S3/DB 全链路：事件结算、orphan dry-run/真删、reconcile 报表、admin preview text/PDF） |
| **合计** | **24** | — | — | — |

### 2.4 结论要点（给“各个接口呢”）

1. **接口级问责成立**：74 行逐条列出 HTTP 测试（精确函数名）+ 深度 + JMeter 标签/样本/延迟，或未压测原因；不存在只给“场景汇总”而无接口归属的条目。
2. **“压测过”只对 50 条成立，其中仅 9 条是统计性负载**；不要把 media/journey 的 1 次样本说成 SLA，也不要把 24 条未压测说成“没测过”。
3. **最强的深度缺口**：owner AI 3 条仅 fake-port 功能测试（无真实 app-ts/embedding/摘要质量）；`process`/`reprocess` 的 HTTP/JMeter 都只到入队+状态；`GET /health`、`GET /metrics` 仅形状；internal 19 条没有性能数据。
4. **最容易被误读的数字**：stress 的 0 errors ≠ 通过——search p95 3690ms 超 3000ms label SLO，analyzer 1/15 FAIL。
5. **单次功能覆盖 ≠ 负载覆盖**：41 条中大量核心写接口（presign/heartbeat/resume、所有 shares/refs/workspaces、batch、trash restore 等）只有 1 次 journey 样本；没有并发/错误注入/规模数据。

## 3. 逐接口总表（全部 74 条，按域分组）

**读表**：测试列 `**A**/**B**/**C**` 是主深度（1.2 定义）；`PR/PV/IG/SC/MC/OA/RC/ARC/HM` 是 1.2 的精确函数简称，后接路由专属功能测试的精确函数名。JMeter 列：`load`/`stress`/`concurrency` 给出 `n/err` 与 `p50/p95/p99`（ms）；`media`/`journey` 的 `单次 n=1/0err/<codes>` 是唯一一次实测值，**不是分位数的统计估计**；`未压测：…` 即无 JMeter 数据。每行末尾给出该接口的残留缺口；所有标签名与 JTL 逐字一致（`{uuid}`/`{id}`/`{token}`/`{bindingId}` 为压测计划中的占位写法）。


### A. 探针（2）

| # | 方法+路径 | 鉴权/分组 | 测试与深度 | JMeter 场景/标签与实测 | 备注 / 残留缺口 |
|---:|---|---|---|---|---|
| 1 | `GET /health` | 探针/无鉴权 | **C** HM；TestHealthEndpointWire | load "GET /health" n=1003/0err p50/p95/p99=2/11/26ms codes 200:1003；stress "GET /health" n=3824/0err p50/p95/p99=2/23/79ms codes 200:3824 | 仅 200 + status/service 形状断言；读混流 5% 权重被 load/stress 覆盖（1003+3824 样本），无业务深度。 |
| 2 | `GET /metrics` | 探针/无鉴权 | **C** HM | 未压测：Prometheus 集群内抓取路径，bench 不抓取（仅契约/形状测试）。 | 仅 200 + Content-Type/文本形状断言；无 appcloud_* 指标值/抓取延迟断言，无 JMeter。 |

### B. 公开分享（3）

| # | 方法+路径 | 鉴权/分组 | 测试与深度 | JMeter 场景/标签与实测 | 备注 / 残留缺口 |
|---:|---|---|---|---|---|
| 3 | `GET /cloud/s/:token` | 公开分享/URL token | **A** SC；TestFileShareLifecycleHTTP、TestFolderShareHTTP、TestExpiredAndBannedSharesAreUniform404 | journey "GET /cloud/s/{token} (journey folder info)" 6ms (单次 n=1/0err/200:1)；journey "GET /cloud/s/{token} (journey locked)" 3ms (单次 n=1/0err/200:1)；journey "GET /cloud/s/{token} (journey revoked)" 2ms (单次 n=1/0err/404:1)；journey "GET /cloud/s/{token}?code=0000 (journey wrong code)" 42ms (单次 n=1/0err/403:1)；journey "GET /cloud/s/{token}?code=2468 (journey info)" 46ms (单次 n=1/0err/200:1) | HTTP 测试覆盖 locked 信息、错误 code 403、正确 code 解锁、撤销/过期/banned 统一 404、文件夹 info；JMeter journey 单次走 200/403/404 分支（403/404 用 Ignore Status，记为 success=true）。 |
| 4 | `POST /cloud/s/:token/attest` | 公开分享/URL token | **A** SC；TestFileShareLifecycleHTTP、TestFolderShareHTTP | journey "POST /cloud/s/{token}/attest (journey folder)" 1ms (单次 n=1/0err/200:1)；journey "POST /cloud/s/{token}/attest (journey)" 2ms (单次 n=1/0err/200:1) | HTTP 测试覆盖 challenge+指纹→ticket/expiresIn、非法指纹/伪造 challenge 422/412；浏览器 JS 证明与 bot 启发式不在覆盖内。JMeter journey 单次（文件+文件夹各 1）。 |
| 5 | `POST /cloud/s/:token/access` | 公开分享/URL token | **A** SC；TestFileShareLifecycleHTTP、TestFolderShareHTTP、TestExpiredAndBannedSharesAreUniform404 | journey "POST /cloud/s/{token}/access (journey folder)" 5ms (单次 n=1/0err/200:1)；journey "POST /cloud/s/{token}/access (journey)" 12ms (单次 n=1/0err/200:1) | HTTP 测试覆盖 X-Fp/X-Ticket 门禁、文件下载 grant、文件夹按 fileId 取成员 grant、403/404；JMeter journey 单次（文件+文件夹各 1），实际字节下载由独立 MinIO 标签验证。 |

### C. 上传 / 预签名（5）

| # | 方法+路径 | 鉴权/分组 | 测试与深度 | JMeter 场景/标签与实测 | 备注 / 残留缺口 |
|---:|---|---|---|---|---|
| 6 | `POST /cloud/upload/init` | owner/X-Uid | **A** PR+PV；TestUploadInitValidationHTTP、TestUploadLifecycleHTTP、TestUploadCompleteRejectsSizeMismatchAndSpoofedType、TestUploadQuotaExceededIsHTTP413、TestUploadMinioEventSettlesAndIsIdempotent、TestUploadLazyInitDefersPresign | concurrency "POST /cloud/upload/init (cap race)" n=12/0err p50/p95/p99=162/174/174ms codes 200:5/429:7；media "POST /cloud/upload/init (media doc)" 114ms (单次 n=1/0err/200:1)；media "POST /cloud/upload/init (media video)" 114ms (单次 n=1/0err/200:1)；journey "POST /cloud/upload/init (journey A lazy)" 20ms (单次 n=1/0err/200:1)；journey "POST /cloud/upload/init (journey MP4 B)" 10ms (单次 n=1/0err/200:1)；journey "POST /cloud/upload/init (journey MP4 C)" 11ms (单次 n=1/0err/200:1)；journey "POST /cloud/upload/init (journey note)" 23ms (单次 n=1/0err/200:1) | 压测覆盖并发 cap race（12 线程，200×5+429×7，429 为预期 success=true）+ media 2 次单次 + journey 4 次单次（A 惰性流程，B/C/note 非惰性）；未覆盖 >10MiB 多分片 / 5GiB / 中断续传失败。 |
| 7 | `POST /cloud/upload/:upload_uuid/presign` | owner/X-Uid | **A** PR+PV；TestUploadLifecycleHTTP、TestUploadLazyInitDefersPresign | journey "POST /cloud/upload/{uuid}/presign (journey)" 2ms (单次 n=1/0err/200:1) | 仅 journey A 惰性流程 1 次；HTTP 测试覆盖 chunk 越界/不属于用户/惰性初始化、多次 presign 幂等。无负载数据。 |
| 8 | `POST /cloud/upload/heartbeat` | owner/X-Uid | **A** PR+PV；TestUploadLifecycleHTTP、TestUploadLazyInitDefersPresign | journey "POST /cloud/upload/heartbeat (journey)" 4ms (单次 n=1/0err/200:1) | 仅 journey A 1 次（ack=true）；HTTP 测试覆盖 session 归属与 ack 语义。无负载数据。 |
| 9 | `POST /cloud/upload/:upload_uuid/resume` | owner/X-Uid | **A** PR+PV；TestUploadLifecycleHTTP | journey "POST /cloud/upload/{uuid}/resume (journey)" 2ms (单次 n=1/0err/200:1) | 仅 journey A 1 次（pendingChunks[0].url 后真实 PUT）；HTTP 测试覆盖无待传块、过期/不存在、跨用户 400。无负载数据。 |
| 10 | `POST /cloud/upload/:upload_uuid/complete` | owner/X-Uid | **A** PR+PV；TestUploadLifecycleHTTP、TestUploadCompleteRejectsSizeMismatchAndSpoofedType、TestUploadMinioEventSettlesAndIsIdempotent | media "POST /cloud/upload/{uuid}/complete (media doc)" 91ms (单次 n=1/0err/200:1)；media "POST /cloud/upload/{uuid}/complete (media video)" 91ms (单次 n=1/0err/200:1)；journey "POST /cloud/upload/{uuid}/complete (journey A)" 71ms (单次 n=1/0err/200:1)；journey "POST /cloud/upload/{uuid}/complete (journey MP4 B)" 33ms (单次 n=1/0err/200:1)；journey "POST /cloud/upload/{uuid}/complete (journey MP4 C)" 40ms (单次 n=1/0err/200:1)；journey "POST /cloud/upload/{uuid}/complete (journey note)" 48ms (单次 n=1/0err/200:1) | media 2 次 + journey 4 次单次；HTTP 测试覆盖尺寸/MIME 不匹配拒绝、幂等 complete、MinIO 事件先结算后 complete。无多分片压测。 |

### D. 文件夹 / 文件 / 视频 / 搜索 / 配额（20）

| # | 方法+路径 | 鉴权/分组 | 测试与深度 | JMeter 场景/标签与实测 | 备注 / 残留缺口 |
|---:|---|---|---|---|---|
| 11 | `GET /cloud/folders` | owner/X-Uid | **A** PR+PV；TestFoldersCRUDAndTreeHTTP、TestUploadLifecycleHTTP、TestFolderShareRefSaveMirrorsTreeHTTP | load "GET /cloud/folders" n=3971/0err p50/p95/p99=2/19/44ms codes 200:3971；stress "GET /cloud/folders" n=15335/0err p50/p95/p99=2/67/289ms codes 200:15335 | load 20% / stress 20% 权重；递归树/字段断言（P），跨用户隔离（HTTP）。 |
| 12 | `POST /cloud/folders` | owner/X-Uid | **A** PR+PV；TestFoldersCRUDAndTreeHTTP、TestUploadLifecycleHTTP、TestRefsSaveListRawDeleteHTTP、TestFolderShareRefSaveMirrorsTreeHTTP、TestWorkspacesCRUDBindingsAndFilesHTTP | load "POST /cloud/folders" n=996/0err p50/p95/p99=12/44/100ms codes 201:996；journey "POST /cloud/folders (journey empty)" 6ms (单次 n=1/0err/201:1)；journey "POST /cloud/folders (journey refs dest)" 5ms (单次 n=1/0err/201:1)；journey "POST /cloud/folders (journey root)" 174ms (单次 n=1/0err/201:1)；journey "POST /cloud/folders (journey sub)" 11ms (单次 n=1/0err/201:1) | load 创建/删除空根文件夹 996 次；journey 根/子/refs/空 4 次单次；HTTP 测试覆盖父级校验/环检测/非法入参。 |
| 13 | `PATCH /cloud/folders/:folder_id` | owner/X-Uid | **A** PR+PV；TestFoldersCRUDAndTreeHTTP | journey "PATCH /cloud/folders/{id} (journey)" 8ms (单次 n=1/0err/200:1) | 仅 journey 1 次（rename，parent 不变）；HTTP 测试覆盖移动/环/自移动/非法 parent/空 patch。无负载。 |
| 14 | `DELETE /cloud/folders/:folder_id` | owner/X-Uid | **A** PR+PV；TestFoldersCRUDAndTreeHTTP、TestFolderShareHTTP | load "DELETE /cloud/folders/{id}" n=995/0err p50/p95/p99=46/132/214ms codes 200:995；journey "DELETE /cloud/folders/{id} (journey empty)" 20ms (单次 n=1/0err/200:1)；journey "DELETE /cloud/folders/{id} (journey refs dest)" 16ms (单次 n=1/0err/200:1)；journey "DELETE /cloud/folders/{id} (journey root)" 20ms (单次 n=1/0err/200:1)；journey "DELETE /cloud/folders/{id} (journey sub)" 12ms (单次 n=1/0err/200:1) | load 空根删除 995 次；journey empty/sub/root/refs dest 4 次单次；force=true 递归删除仅 HTTP 测试覆盖。 |
| 15 | `GET /cloud/videos` | owner/X-Uid | **A** PR+PV；TestVideosListDetailUpdateDeleteHTTP、TestUploadLifecycleHTTP | load "GET /cloud/videos" n=6174/0err p50/p95/p99=3/21/45ms codes 200:6174；stress "GET /cloud/videos" n=22613/0err p50/p95/p99=2/56/238ms codes 200:22613 | load 30% / stress 30% 权重；分页/pageSize 上限/folderId 过滤/字段断言；另 HTTP 测试覆盖非法 folderId 422。 |
| 16 | `GET /cloud/video/:upload_uuid` | owner/X-Uid | **A** PR+PV；TestVideosListDetailUpdateDeleteHTTP、TestUpdateVideoTagsPersists、TestProcessAndReprocessHTTP、TestTrashRestorePurgeAndEmptyHTTP、TestBatchEndpointsLifecycleHTTP、TestRefsSaveListRawDeleteHTTP、TestFileShareLifecycleHTTP | media "GET /cloud/video/{uuid} (media detail)" 3ms (单次 n=1/0err/200:1)；journey "GET /cloud/video/{uuid} (journey)" 4ms (单次 n=1/0err/200:1) | 仅 media + journey 各 1 次；无负载；HTTP 测试覆盖详情字段/404/跨用户 404。 |
| 17 | `PATCH /cloud/video/:upload_uuid` | owner/X-Uid | **A** PR+PV；TestVideosListDetailUpdateDeleteHTTP、TestUpdateVideoTagsPersists、TestUpdateVideoDBErrorIsNot404、TestRefsSaveListRawDeleteHTTP、TestFileShareLifecycleHTTP | journey "PATCH /cloud/video/{uuid} (journey)" 17ms (单次 n=1/0err/200:1) | 仅 journey 1 次（title/description/tags 持久化，folder 不变）；HTTP 测试覆盖 tags 数组/清空、DB 错误 500 非 404、跨用户、originalName 清理。无负载。 |
| 18 | `DELETE /cloud/video/:upload_uuid` | owner/X-Uid | **A** PR+PV；TestVideosListDetailUpdateDeleteHTTP、TestFileShareLifecycleHTTP、TestRefsSaveListRawDeleteHTTP、TestHLSEnabledWatchLifecycleHTTP | media "DELETE /cloud/video/{uuid} (media doc trash)" 23ms (单次 n=1/0err/200:1)；media "DELETE /cloud/video/{uuid} (media video trash)" 14ms (单次 n=1/0err/200:1)；journey "DELETE /cloud/video/{uuid} (journey A trash again)" 17ms (单次 n=1/0err/200:1)；journey "DELETE /cloud/video/{uuid} (journey A trash)" 13ms (单次 n=1/0err/200:1)；journey "DELETE /cloud/video/{uuid} (journey C trash)" 9ms (单次 n=1/0err/200:1)；journey "DELETE /cloud/video/{uuid} (journey D trash)" 21ms (单次 n=1/0err/200:1) | media 2 次 + journey 4 次单次软删；HTTP 测试覆盖软删/重复删 404/跨用户 404、HLS 播放 token 撤销、软删保留 HLS 对象；无负载。 |
| 19 | `POST /cloud/video/:upload_uuid/process` | owner/X-Uid | **A** PR+PV；TestProcessAndReprocessHTTP | journey "POST /cloud/video/{uuid}/process (journey)" 12ms (单次 n=1/0err/200:1) | journey 1 次仅入队（pipeline disabled）；HTTP 测试断言 DB vectorizable/vector_status=pending、outbox cloud_vector_task 行与 tier 优先级、重复 409、done 409、跨用户 404；未验证实际切块/embedding/摘要。 |
| 20 | `POST /cloud/video/:upload_uuid/reprocess` | owner/X-Uid | **A** PR+PV；TestProcessAndReprocessHTTP | journey "POST /cloud/video/{uuid}/reprocess (journey)" 12ms (单次 n=1/0err/200:1) | journey 1 次仅入队；HTTP 测试断言 taskId=uuid:…、状态回 pending、30s 冷却、立即重复 409、跨用户 404；无真实 AI 入库验证。 |
| 21 | `GET /cloud/video/:upload_uuid/status` | owner/X-Uid | **A** PR+PV；TestProcessAndReprocessHTTP | journey "GET /cloud/video/{uuid}/status (journey after process)" 2ms (单次 n=1/0err/200:1)；journey "GET /cloud/video/{uuid}/status (journey)" 2ms (单次 n=1/0err/200:1) | journey 2 次单次（入队前后）；HTTP 测试断言 pending/done 与 vectorChunkCount。无负载。 |
| 22 | `GET /cloud/video/:upload_uuid/preview` | owner/X-Uid | **A** PR+PV；TestVideosListDetailUpdateDeleteHTTP | media "GET /cloud/video/{uuid}/preview (media doc)" 4ms (单次 n=1/0err/200:1)；media "GET /cloud/video/{uuid}/preview (media video)" 6ms (单次 n=1/0err/200:1) | media 2 次单次（video 形状 + text 文档全文抽取）；HTTP 测试覆盖 offset/limit 分页、空文本、PDF 非文本、404/跨用户；docx/xlsx/pptx/PDF 解析只在单元测试，无 bench。 |
| 23 | `GET /cloud/video/:upload_uuid/raw` | owner/X-Uid | **A** PR+PV；TestVideosListDetailUpdateDeleteHTTP | media "GET /cloud/video/{uuid}/raw (media doc)" 4ms (单次 n=1/0err/200:1)；media "GET /cloud/video/{uuid}/raw (media raw)" 3ms (单次 n=1/0err/200:1) | media 2 次单次（video 预签名 grant + text 内联 content）；HTTP 测试断言 viewMode/content/fileName；真实下载字节走 MinIO 数据面标签（非 app-cloud 路由）。 |
| 24 | `GET /cloud/video/:upload_uuid/hls` | owner/X-Uid | **A** PR+PV；TestHLSEnabledWatchLifecycleHTTP、TestHLSFailureUnsupportedAndOwnershipHTTP | media "GET /cloud/video/{uuid}/hls (media poll)" n=4/0err p50/p95/p99=4/6/6ms (200:4) | media 轮询 4 次（queued/processing→ready，约 2s；同一轮询循环，非负载）；HTTP 真实 ffmpeg 测试覆盖 ready 描述符+cookie、重复观看不重编码、failed/retryable、unsupported、跨用户不泄漏；默认 640x360 单码率，无 ABR。 |
| 25 | `POST /cloud/video/:upload_uuid/hls/retry` | owner/X-Uid | **A** PR+PV；TestHLSEnabledWatchLifecycleHTTP、TestHLSFailureUnsupportedAndOwnershipHTTP | 未压测：需构造 HLS 失败/重试夹具；media 只跑成功观看路径（HTTP 真 ffmpeg 测试已覆盖）。 | 无 JMeter；HTTP 真实 ffmpeg 测试覆盖：ready 强制重打包（新 version prefix）、坏源失败→手动 retry→仍失败、text 返回 unsupported、跨用户/不存在 404、软删后 404。 |
| 26 | `GET /cloud/quota` | owner/X-Uid | **A** PR+PV；TestUploadInitValidationHTTP、TestUploadLifecycleHTTP、TestUploadCompleteRejectsSizeMismatchAndSpoofedType、TestUploadQuotaExceededIsHTTP413、TestUploadMinioEventSettlesAndIsIdempotent、TestTrashRestorePurgeAndEmptyHTTP、TestBatchEndpointsLifecycleHTTP、TestRefsSaveListRawDeleteHTTP、TestHLSEnabledWatchLifecycleHTTP、TestInternalFilesLifecycleHTTP | load "GET /cloud/quota" n=2993/0err p50/p95/p99=11/71/173ms codes 200:2993；stress "GET /cloud/quota" n=11479/0err p50/p95/p99=75/475/1207ms codes 200:11479；concurrency "GET /cloud/quota (stampede)" n=90/0err p50/p95/p99=18/163/166ms codes 200:90 | load 15% / stress 15% 权重 + concurrency quota stampede（30 线程×3 轮）；断言非空 error 即失败、quota>0、tier 非空；会员/目录由 httptest pay stub 提供，不是真实 app-pay。 |
| 27 | `GET /cloud/search` | owner/X-Uid | **A** PR+PV；TestVideosListDetailUpdateDeleteHTTP | load "GET /cloud/search" n=2007/0err p50/p95/p99=17/1283/1667ms codes 200:2007；stress "GET /cloud/search" n=7628/0err p50/p95/p99=6/3690/5147ms codes 200:7628 | load 10% / stress 10% 权重；仅关键词/名称搜索（requireSearchHits=true）；HTTP 测试覆盖去空白 422/大小写/隔离/total==len；stress p95 3690ms>3000 label SLO（analyzer FAIL），0 err。 |
| 28 | `GET /cloud/search/semantic` | owner/X-Uid | **B** PR+PV；TestSearchSemanticEndpoint、TestSearchSemanticUnavailableIs503 | 未压测：需 Search 能力 + app-ts 语义索引（bench 关闭 AI/Mongo）。 | 无 JMeter：需 Search 能力 + app-ts 语义索引（bench 关闭 AI/Mongo）；HTTP 假端口测试覆盖聚合/limit/folder scope/空目录短路/503。 |
| 29 | `GET /cloud/video/:upload_uuid/summary` | owner/X-Uid | **B** PR+PV；TestVideoSummaryReturnsSummaryAndFileIdentity、TestVideoSummaryWithoutSummaryStillReturnsIdentity、TestVideoSummaryAuthAndNotFound | 未压测：需 Summary 能力 + app-ts/Mongo（bench 关闭 pipeline/Mongo）。 | 无 JMeter：需 Summary 能力 + AI/Mongo（bench 关闭 pipeline/Mongo）；HTTP 假端口测试覆盖可用摘要/缺失摘要仍返回身份/404/503。 |
| 30 | `GET /cloud/video/:upload_uuid/similar` | owner/X-Uid | **B** PR+PV；TestSimilarEndpoint | 未压测：需 Search 能力 + app-ts（bench 关闭 AI/Mongo）。 | 无 JMeter：需 Search 能力 + app-ts（bench 关闭 AI/Mongo）；HTTP 假端口测试覆盖自排除、summary 缺失回退标题、404/503。 |

### E. Owner 分享（6）

| # | 方法+路径 | 鉴权/分组 | 测试与深度 | JMeter 场景/标签与实测 | 备注 / 残留缺口 |
|---:|---|---|---|---|---|
| 31 | `POST /cloud/video/:upload_uuid/share` | owner/X-Uid | **A** PR+PV；TestFileShareLifecycleHTTP、TestRefsSaveListRawDeleteHTTP、TestAdminReviewPreviewHappyPathHTTP | journey "POST /cloud/video/{uuid}/share (journey)" 48ms (单次 n=1/0err/201:1) | 仅 journey 1 次创建（201：code 1357、expiresInDays 1、maxDownloads 5、legal/contentReview acks、token/share_url）；HTTP 测试覆盖入参校验/合法 code/无 code/404/跨用户。无负载。 |
| 32 | `GET /cloud/video/:upload_uuid/shares` | owner/X-Uid | **A** PR+PV；TestFileShareLifecycleHTTP | journey "GET /cloud/video/{uuid}/shares (journey)" 3ms (单次 n=1/0err/200:1) | 仅 journey 1 次（含新建 id/token/target_type）；HTTP 测试覆盖列表/撤销后状态/跨用户 404。无负载。 |
| 33 | `POST /cloud/folders/:folder_id/share` | owner/X-Uid | **A** PR+PV；TestFolderShareHTTP、TestFolderShareRefSaveMirrorsTreeHTTP | journey "POST /cloud/folders/{id}/share (journey)" 14ms (单次 n=1/0err/201:1) | 仅 journey 1 次（无 code 的文件夹分享 201）；HTTP 测试覆盖 folder_id 校验/acks/code/跨用户 404。无负载。 |
| 34 | `GET /cloud/folders/:folder_id/shares` | owner/X-Uid | **A** PR+PV；TestFolderShareHTTP | journey "GET /cloud/folders/{id}/shares (journey)" 3ms (单次 n=1/0err/200:1) | 仅 journey 1 次；HTTP 测试覆盖包含 token/target_type、跨用户 404、删除后 404。无负载。 |
| 35 | `PATCH /cloud/shares/:share_id/code` | owner/X-Uid | **A** PR+PV；TestFileShareLifecycleHTTP | journey "PATCH /cloud/shares/{id}/code (journey)" 43ms (单次 n=1/0err/200:1) | journey 1357→2468 单次；HTTP 测试覆盖非法 code 422/400、越权、改码后旧码失效/新码解锁、列表 has_code。无负载。 |
| 36 | `DELETE /cloud/shares/:share_id` | owner/X-Uid | **A** PR+PV；TestFileShareLifecycleHTTP、TestRefsSaveListRawDeleteHTTP、TestAdminReviewPreviewHappyPathHTTP | journey "DELETE /cloud/shares/{id} (journey file)" 15ms (单次 n=1/0err/200:1)；journey "DELETE /cloud/shares/{id} (journey folder)" 7ms (单次 n=1/0err/200:1) | journey file+folder 各 1 次；HTTP 测试覆盖撤销后公开 404/列表 is_revoked/关联 ref 失效/管理预览不受撤销影响。无负载。 |

### F. 引用 refs（4）

| # | 方法+路径 | 鉴权/分组 | 测试与深度 | JMeter 场景/标签与实测 | 备注 / 残留缺口 |
|---:|---|---|---|---|---|
| 37 | `POST /cloud/refs` | owner/X-Uid | **A** PR+PV；TestRefsSaveListRawDeleteHTTP、TestFolderShareRefSaveMirrorsTreeHTTP | journey "POST /cloud/refs (journey)" 9ms (单次 n=1/0err/200:1) | journey 单次（保存 1 个 alive ref）；HTTP 测试覆盖无 token/不存在/无 code/错 code/目标目录越权/重复保存 saved=0/文件夹分享镜像树 saved=1。无负载。 |
| 38 | `GET /cloud/refs` | owner/X-Uid | **A** PR+PV；TestRefsSaveListRawDeleteHTTP、TestFolderShareRefSaveMirrorsTreeHTTP | journey "GET /cloud/refs?folderId=... (journey empty)" 3ms (单次 n=1/0err/200:1)；journey "GET /cloud/refs?folderId=... (journey)" 5ms (单次 n=1/0err/200:1) | journey 2 次单次（有 1 条 / 删除后空）；HTTP 测试覆盖 folderId 过滤/非法 422/跨用户空列表；无负载。 |
| 39 | `GET /cloud/refs/:ref_id/raw` | owner/X-Uid | **A** PR+PV；TestRefsSaveListRawDeleteHTTP、TestFolderShareRefSaveMirrorsTreeHTTP | journey "GET /cloud/refs/{id}/raw (journey)" 4ms (单次 n=1/0err/200:1) | journey 1 次 grant（真实字节下载由 MinIO 标签验证）；HTTP 测试覆盖 download=1、非法/不存在/跨用户/源撤销或删除后 404。无负载。 |
| 40 | `DELETE /cloud/refs/:ref_id` | owner/X-Uid | **A** PR+PV；TestRefsSaveListRawDeleteHTTP | journey "DELETE /cloud/refs/{id} (journey)" 16ms (单次 n=1/0err/200:1) | journey 1 次（deleted=true）；HTTP 测试覆盖跨用户 404、删除后 raw 404、重复删 404、保存计数递减。无负载。 |

### G. 回收站 / 批量（7）

| # | 方法+路径 | 鉴权/分组 | 测试与深度 | JMeter 场景/标签与实测 | 备注 / 残留缺口 |
|---:|---|---|---|---|---|
| 41 | `GET /cloud/trash` | owner/X-Uid | **A** PR+PV；TestTrashRestorePurgeAndEmptyHTTP、TestBatchEndpointsLifecycleHTTP、TestFoldersCRUDAndTreeHTTP、TestVideosListDetailUpdateDeleteHTTP | load "GET /cloud/trash" n=3041/0err p50/p95/p99=10/36/71ms codes 200:3041；stress "GET /cloud/trash" n=11358/0err p50/p95/p99=37/267/544ms codes 200:11358；journey "GET /cloud/trash (journey empty verify)" 2ms (单次 n=1/0err/200:1)；journey "GET /cloud/trash (journey verify)" 3ms (单次 n=1/0err/200:1) | load 15% / stress 15% 权重（分页/字段/deleted_at/purge_at 断言）；journey 2 次单次（有内容/清空后）；跨用户不泄漏在 HTTP 测试覆盖。 |
| 42 | `POST /cloud/trash/:upload_uuid/restore` | owner/X-Uid | **A** PR+PV；TestTrashRestorePurgeAndEmptyHTTP | journey "POST /cloud/trash/{uuid}/restore (journey A)" 10ms (单次 n=1/0err/200:1)；journey "POST /cloud/trash/{uuid}/restore (journey C)" 6ms (单次 n=1/0err/200:1) | journey A/C 2 次单次（restored=true + snake_case upload_uuid）；HTTP 测试覆盖不存在/跨用户 404、恢复后回到列表/quota。无负载。 |
| 43 | `DELETE /cloud/trash/:upload_uuid` | owner/X-Uid | **A** PR+PV；TestTrashRestorePurgeAndEmptyHTTP | media "DELETE /cloud/trash/{uuid} (media doc purge)" 57ms (单次 n=1/0err/200:1)；media "DELETE /cloud/trash/{uuid} (media video purge)" 61ms (单次 n=1/0err/200:1)；journey "DELETE /cloud/trash/{uuid} (journey A purge)" 25ms (单次 n=1/0err/200:1)；journey "DELETE /cloud/trash/{uuid} (journey D purge)" 19ms (单次 n=1/0err/200:1) | media 2 次（doc/video purge）+ journey 2 次（A/D）单次；HTTP 测试覆盖同步 purge（S3 源+HLS 资产+DB 行+quota）、跨用户 404、再删 404；无批量大对象/失败注入。 |
| 44 | `DELETE /cloud/trash` | owner/X-Uid | **A** PR+PV；TestTrashRestorePurgeAndEmptyHTTP | journey "DELETE /cloud/trash (journey empty)" 28ms (单次 n=1/0err/200:1) | journey 1 次单次（purged>=1，最终 trash 空）；HTTP 测试覆盖空回收站 purged=0、跨用户互不影响。无负载。 |
| 45 | `POST /cloud/videos/batch-delete` | owner/X-Uid | **A** PR+PV；TestBatchEndpointsLifecycleHTTP | journey "POST /cloud/videos/batch-delete (journey B,C)" 20ms (单次 n=1/0err/200:1)；journey "POST /cloud/videos/batch-delete (journey B,C,D)" 37ms (单次 n=1/0err/200:1) | journey 2 次单次（B,C,D 与 B,C；succeeded/failed/results 顺序与 ok/upload_uuid）；HTTP 测试覆盖重复 uuid 去重/不存在/跨用户/顺序；无大批量/并发压测。 |
| 46 | `POST /cloud/trash/batch-restore` | owner/X-Uid | **A** PR+PV；TestBatchEndpointsLifecycleHTTP | journey "POST /cloud/trash/batch-restore (journey B,C,D)" 41ms (单次 n=1/0err/200:1) | journey 1 次单次（B,C,D：succeeded 3/failed 0）；HTTP 测试覆盖不存在/跨用户条目计入 failed、返回顺序；无大批量压测。 |
| 47 | `POST /cloud/trash/batch-purge` | owner/X-Uid | **A** PR+PV；TestBatchEndpointsLifecycleHTTP | journey "POST /cloud/trash/batch-purge (journey B)" 24ms (单次 n=1/0err/200:1) | journey 1 次单次（B：succeeded 1/failed 0）；HTTP 测试覆盖不存在/跨用户/真实 S3 对象删除与 quota 回收；无大批量压测。 |

### H. Workspaces（8）

| # | 方法+路径 | 鉴权/分组 | 测试与深度 | JMeter 场景/标签与实测 | 备注 / 残留缺口 |
|---:|---|---|---|---|---|
| 48 | `GET /workspaces` | owner/X-Uid | **A** PR+PV；TestWorkspacesCRUDBindingsAndFilesHTTP | journey "GET /workspaces (journey list)" 4ms (单次 n=1/0err/200:1) | 仅 journey 1 次（list 含新建 id）；HTTP 测试覆盖空列表/跨用户 []/删除后消失。无负载。 |
| 49 | `POST /workspaces` | owner/X-Uid | **A** PR+PV；TestWorkspacesCRUDBindingsAndFilesHTTP、TestWorkspaceIncludeSubfoldersSemantics | journey "POST /workspaces (journey)" 16ms (单次 n=1/0err/201:1) | journey 1 次（201：id/name/description/空 bindings/counts/createdAt）；HTTP 测试覆盖 name 必填/长度/非法 body 400。无负载。 |
| 50 | `GET /workspaces/:workspace_id` | owner/X-Uid | **A** PR+PV；TestWorkspacesCRUDBindingsAndFilesHTTP、TestWorkspaceIncludeSubfoldersSemantics | journey "GET /workspaces/{id} (journey gone)" 2ms (单次 n=1/0err/404:1)；journey "GET /workspaces/{id} (journey)" 3ms (单次 n=1/0err/200:1) | journey 2 次单次（200 正常 + 删除后 404）；HTTP 测试覆盖非法 id 400/不存在 404/跨用户 404。无负载。 |
| 51 | `PATCH /workspaces/:workspace_id` | owner/X-Uid | **A** PR+PV；TestWorkspacesCRUDBindingsAndFilesHTTP | journey "PATCH /workspaces/{id} (journey)" 17ms (单次 n=1/0err/200:1) | journey 1 次单次（rename+description）；HTTP 测试覆盖部分字段/非法 JSON/跨用户 404/非法 id 400。无负载。 |
| 52 | `DELETE /workspaces/:workspace_id` | owner/X-Uid | **A** PR+PV；TestWorkspacesCRUDBindingsAndFilesHTTP | journey "DELETE /workspaces/{id} (journey)" 15ms (单次 n=1/0err/200:1) | journey 1 次单次（deleted=true，随后 GET 404）；HTTP 测试覆盖跨用户 404、重复删 404。无负载。 |
| 53 | `POST /workspaces/:workspace_id/bindings` | owner/X-Uid | **A** PR+PV；TestWorkspacesCRUDBindingsAndFilesHTTP、TestWorkspaceIncludeSubfoldersSemantics | journey "POST /workspaces/{id}/bindings (journey file)" 26ms (单次 n=1/0err/200:1)；journey "POST /workspaces/{id}/bindings (journey folder no-sub)" 33ms (单次 n=1/0err/200:1)；journey "POST /workspaces/{id}/bindings (journey folder sub)" 34ms (单次 n=1/0err/200:1) | journey 3 次单次（folder includeSubfolders=false/true、file）；HTTP 测试覆盖非法 bindType/跨用户 folder 403/不存在 404/重复绑定/顺序。无负载。 |
| 54 | `DELETE /workspaces/:workspace_id/bindings/:binding_id` | owner/X-Uid | **A** PR+PV；TestWorkspacesCRUDBindingsAndFilesHTTP、TestWorkspaceIncludeSubfoldersSemantics | journey "DELETE /workspaces/{id}/bindings/{bindingId} (journey)" 30ms (单次 n=1/0err/200:1) | journey 1 次单次；HTTP 测试覆盖非法 binding_id 400/不存在 404/跨用户 404/实际移除。无负载。 |
| 55 | `GET /workspaces/:workspace_id/files` | owner/X-Uid | **A** PR+PV；TestWorkspacesCRUDBindingsAndFilesHTTP、TestWorkspaceIncludeSubfoldersSemantics | journey "GET /workspaces/{id}/files (journey no-sub)" 21ms (单次 n=1/0err/200:1)；journey "GET /workspaces/{id}/files (journey sub)" 14ms (单次 n=1/0err/200:1) | journey 2 次单次（false→[]；true→[D]）；HTTP 测试覆盖 includeSubfolders 语义、vectorizable/status 字段、删除绑定/工作区后变化。无负载。 |

### I. Internal M2M（14）

| # | 方法+路径 | 鉴权/分组 | 测试与深度 | JMeter 场景/标签与实测 | 备注 / 残留缺口 |
|---:|---|---|---|---|---|
| 56 | `GET /internal/cloud/summary` | internal M2M/apikey+uid | **B** IG；TestInternalSummaryAuth | 未压测：内网 M2M（apikey+?uid），bench 无内网凭证且不覆盖 /internal；summary/similar/document-text/KG 还需 AI/Mongo。 | 无 JMeter：内网 M2M + Summary 能力 + AI/Mongo；HTTP 假端口测试覆盖 503(未配置 key)/401/UID 422、apikey 与 Bearer 对称、有效 200 payload。 |
| 57 | `GET /internal/cloud/similar` | internal M2M/apikey+uid | **B** IG；TestInternalSimilarAuth | 未压测：内网 M2M（apikey+?uid），bench 无内网凭证且不覆盖 /internal；summary/similar/document-text/KG 还需 AI/Mongo。 | 无 JMeter：内网 M2M + Search 能力 + app-ts；HTTP 假端口测试覆盖未配置 key 503、错 apikey 401、有效 200；语义业务单测覆盖自排除/回退。 |
| 58 | `GET /internal/cloud/document-text` | internal M2M/apikey+uid | **B** IG；TestDocumentTextAuthAndUIDValidation、TestDocumentTextServesFullBodyAndIdentity、TestDocumentTextTitleAndHashFallbacks、TestDocumentTextNotFoundAndUnavailable、TestDocumentTextRejectsOversizeBody、TestDocumentTextRouteRegistered | 未压测：内网 M2M（apikey+?uid），bench 无内网凭证且不覆盖 /internal；summary/similar/document-text/KG 还需 AI/Mongo。 | 无 JMeter：内网 M2M + Mongo 解析文档；bench Mongo 关闭。HTTP 测试用 fake reader 覆盖全文不截断/8MiB 上限/标题与 hash 回退/404 vs 503/认证与 uid 校验（真实 router 注册另测）。 |
| 59 | `GET /internal/cloud/kg/documents` | internal M2M/apikey+uid | **B** IG；TestKGDocumentsRoutesRegistered、TestKGDocumentsAuthAndUIDValidation、TestKGDocumentsListingPagination、TestKGDocumentsListingErrorIs500 | 未压测：内网 M2M（apikey+?uid），bench 无内网凭证且不覆盖 /internal；summary/similar/document-text/KG 还需 AI/Mongo。 | 无 JMeter：内网 M2M + Mongo KG 读；bench Mongo 关闭。HTTP 测试用 fake reader 覆盖 cursor/limit（0/1000 钳制）、空页 next_cursor=null、store error 500、路由注册。 |
| 60 | `GET /internal/cloud/kg/document` | internal M2M/apikey+uid | **B** IG；TestKGDocumentsRoutesRegistered、TestKGDocumentsAuthAndUIDValidation、TestKGDocumentBodyTruncation、TestKGDocumentMissingAndErrors | 未压测：内网 M2M（apikey+?uid），bench 无内网凭证且不覆盖 /internal；summary/similar/document-text/KG 还需 AI/Mongo。 | 无 JMeter：内网 M2M + Mongo KG 读；bench Mongo 关闭。HTTP 测试用 fake reader 覆盖正文截断/缺失 upload_uuid 422/不存在 404/错误映射。 |
| 61 | `POST /internal/cloud/folders` | internal M2M/apikey+uid | **A** IG；TestInternalFoldersCreateAndListHTTP | 未压测：内网 M2M（apikey+?uid），bench 无内网凭证且不覆盖 /internal；summary/similar/document-text/KG 还需 AI/Mongo。 | 无 JMeter：内网 M2M；HTTP 全链路覆盖创建/父级归属/非法入参 422/跨用户父目录 400/list 包含。 |
| 62 | `GET /internal/cloud/folders` | internal M2M/apikey+uid | **A** IG；TestInternalFoldersCreateAndListHTTP、TestInternalFolderListingRoot、TestInternalFolderListingByParent、TestInternalFolderListingEmptyIsArray、TestInternalFolderListingValidation、TestInternalFolderListingStoreError、TestInternalFoldersRouteRegistered | 未压测：内网 M2M（apikey+?uid），bench 无内网凭证且不覆盖 /internal；summary/similar/document-text/KG 还需 AI/Mongo。 | 无 JMeter：内网 M2M；HTTP 全链路 + fake Lister 覆盖一级列表/parent_id 过滤/空为 []/非法入参/存储错误 500/无 DB 503 降级。 |
| 63 | `POST /internal/cloud/files` | internal M2M/apikey+uid | **A** IG；TestInternalFilesLifecycleHTTP | 未压测：内网 M2M（apikey+?uid），bench 无内网凭证且不覆盖 /internal；summary/similar/document-text/KG 还需 AI/Mongo。 | 无 JMeter：内网 M2M；HTTP 全链路覆盖 artifact 上传（SHA-256、quota、S3 对象、vectorizable=false）、空/超大 400、目标目录校验。 |
| 64 | `GET /internal/cloud/files` | internal M2M/apikey+uid | **A** IG；TestInternalFilesLifecycleHTTP | 未压测：内网 M2M（apikey+?uid），bench 无内网凭证且不覆盖 /internal；summary/similar/document-text/KG 还需 AI/Mongo。 | 无 JMeter：内网 M2M；HTTP 全链路覆盖列表/分页 limit+offset/folder_id 过滤/跨用户空/非法 folder_id 422。 |
| 65 | `GET /internal/cloud/files/:upload_uuid` | internal M2M/apikey+uid | **A** IG；TestInternalFilesLifecycleHTTP | 未压测：内网 M2M（apikey+?uid），bench 无内网凭证且不覆盖 /internal；summary/similar/document-text/KG 还需 AI/Mongo。 | 无 JMeter：内网 M2M；HTTP 全链路覆盖下载流内容/无 DB 503/不存在/跨用户 404。 |
| 66 | `PUT /internal/cloud/files/:upload_uuid` | internal M2M/apikey+uid | **A** IG；TestInternalFilesLifecycleHTTP | 未压测：内网 M2M（apikey+?uid），bench 无内网凭证且不覆盖 /internal；summary/similar/document-text/KG 还需 AI/Mongo。 | 无 JMeter：内网 M2M；HTTP 全链路覆盖原地替换（metadata、vector 状态重置、quota delta、S3 对象）、空 body 400、不存在/跨用户 404。 |
| 67 | `DELETE /internal/cloud/files/:upload_uuid` | internal M2M/apikey+uid | **A** IG；TestInternalFilesLifecycleHTTP | 未压测：内网 M2M（apikey+?uid），bench 无内网凭证且不覆盖 /internal；summary/similar/document-text/KG 还需 AI/Mongo。 | 无 JMeter：内网 M2M；HTTP 全链路覆盖软删+S3 对象删除+quota 回收、跨用户/再删 404、列表消失。 |
| 68 | `POST /internal/cloud/avatar` | internal M2M/apikey+uid | **A** IG；TestInternalAvatarUploadAndReadHTTP | 未压测：内网 M2M（apikey+?uid），bench 无内网凭证且不覆盖 /internal；summary/similar/document-text/KG 还需 AI/Mongo。 | 无 JMeter：内网 M2M；HTTP 全链路覆盖 PNG/JPEG 上传、2MB 上限、Content-Type 校验、缺文件 400。 |
| 69 | `GET /internal/cloud/avatar` | internal M2M/apikey+uid | **A** IG；TestInternalAvatarUploadAndReadHTTP | 未压测：内网 M2M（apikey+?uid），bench 无内网凭证且不覆盖 /internal；summary/similar/document-text/KG 还需 AI/Mongo。 | 无 JMeter：内网 M2M；HTTP 全链路覆盖读取已上传头像、missing key 400、不存在/跨用户 404。 |

### J. Internal ops / admin（5）

| # | 方法+路径 | 鉴权/分组 | 测试与深度 | JMeter 场景/标签与实测 | 备注 / 残留缺口 |
|---:|---|---|---|---|---|
| 70 | `POST /internal/cloud/minio/events` | internal ops/Bearer event token | **A** MC；TestUploadMinioEventSettlesAndIsIdempotent、TestMinioEventWebhookContract | 未压测：MinIO webhook 回调（event token），bench 直连 API 不经 MinIO 事件。 | 无 JMeter：MinIO webhook 回调（event token），bench 直连 API 不经 MinIO 事件；HTTP 全链路覆盖 init→事件结算→complete 幂等；契约覆盖 503/401/400/非 multipart/未知 session no-op。 |
| 71 | `GET /internal/cloud/orphans` | internal ops/Bearer event token | **A** OA；TestOrphanAdminContract | 未压测：内网 ops 管理面（Bearer event token），bench 不覆盖 /internal。 | 无 JMeter：ops 只读管理面；HTTP 全链路（fake S3）覆盖 old orphan 列表、age 过滤、auto_delete=false、owned/fresh 排除、token fail-closed。 |
| 72 | `POST /internal/cloud/orphans/delete` | internal ops/Bearer event token | **A** OA；TestOrphanAdminContract | 未压测：内网 ops 管理面（Bearer event token），bench 不覆盖 /internal。 | 无 JMeter：ops 管理面；HTTP 全链路（fake S3）覆盖 keys 校验/1000 上限/dry-run 默认不删/显式真实删除仅删 orphan（不删 owned/非法 key）/逐 key 结果。 |
| 73 | `GET /internal/cloud/reconcile` | internal ops/?uid=（无 Bearer） | **A** RC；TestReconcileEndpointContract | 未压测：内网 ops 只读对账面（?uid=），bench 不覆盖 /internal。 | 无 JMeter：ops 只读对账；HTTP 全链路（fake S3）覆盖 uid 校验、db_active_bytes/count、minio_bytes/count、orphan_objects/missing_objects/drift_bytes/orphan_sample、只读不删。 |
| 74 | `GET /internal/cloud/admin-review/shares/:share_id/files/:file_id/preview` | internal admin/Bearer review token | **A** ARC；TestAdminReviewPreviewHappyPathHTTP（+ internal/router：TestAdminReviewFailsClosedWithoutToken、TestAdminReviewRejectsWrongToken） | 未压测：admin 专用 Bearer review token，bench 无此 token 且不覆盖 /internal。 | 无 JMeter：admin 专用 Bearer，bench 无 review token；HTTP 全链路覆盖 text 抽取/PDF presigned grant/撤销分享后仍可审/越界文件 404/token 门控；另有 router 层 fail-closed 测试。 |
## 4. 按接口实测性能（逐 label 实测表与口径）

> 本节所有表由当前 `results.jtl` 重算；label 文本与 JTL 逐字一致。统计性分位数只适用于 4.1 的 load/stress/concurrency；4.2/4.3 的 n=1 只是单次实测值。

### 4.1 统计性负载（load / stress / concurrency，逐 label）

单位 ms；p50/p95/p99 为 JTL elapsed 的 nearest-rank；n/err = 样本数/错误数（success=false）。codes 为 HTTP 状态分布。

| 场景 | label | n | err | p50 | p95 | p99 | max | codes | 断言/SLO 关键点 |
|---|---|---:|---:|---:|---:|---:|---:|---|---|
| load | `DELETE /cloud/folders/{id}` | 995 | 0 | 46 | 132 | 214 | 738 | 200:995 | 200; deleted=true/affectedFiles 0 |
| load | `GET /cloud/folders` | 3971 | 0 | 2 | 19 | 44 | 339 | 200:3971 | 200; 递归 folders 数组/字段 |
| load | `GET /cloud/quota` | 2993 | 0 | 11 | 71 | 173 | 398 | 200:2993 | 200; 非空 error 即失败；quota>0/tier |
| load | `GET /cloud/search` | 2007 | 0 | 17 | 1283 | 1667 | 2192 | 200:2007 | 200; results/total==len/≤50/hits；load 中 p95 1283ms 仍 ≤3000ms |
| load | `GET /cloud/trash` | 3041 | 0 | 10 | 36 | 71 | 583 | 200:3041 | 200; items 字段/deleted_at/purge_at |
| load | `GET /cloud/videos` | 6174 | 0 | 3 | 21 | 45 | 282 | 200:6174 | 200; page/pageSize/total/hasMore/字段 |
| load | `GET /health` | 1003 | 0 | 2 | 11 | 26 | 550 | 200:1003 | 200; status=ok/service=app-cloud |
| load | `POST /cloud/folders` | 996 | 0 | 12 | 44 | 100 | 211 | 201:996 | 201; id>0/name bench-*/parent null/video_count 0 |
| stress | `GET /cloud/folders` | 15335 | 0 | 2 | 67 | 289 | 1505 | 200:15335 | 200; 递归 folders 数组/字段 |
| stress | `GET /cloud/quota` | 11479 | 0 | 75 | 475 | 1207 | 2198 | 200:11479 | 200; 非空 error 即失败；quota>0/tier |
| stress | `GET /cloud/search` | 7628 | 0 | 6 | 3690 | 5147 | 7543 | 200:7628 | 200; results/total==len/≤50/hits；**p95 3690 > 3000ms label SLO → 该项 FAIL** |
| stress | `GET /cloud/trash` | 11358 | 0 | 37 | 267 | 544 | 1278 | 200:11358 | 200; items 字段/deleted_at/purge_at |
| stress | `GET /cloud/videos` | 22613 | 0 | 2 | 56 | 238 | 1035 | 200:22613 | 200; page/pageSize/total/hasMore/字段 |
| stress | `GET /health` | 3824 | 0 | 2 | 23 | 79 | 579 | 200:3824 | 200; status=ok/service=app-cloud |
| concurrency | `GET /cloud/quota (stampede)` | 90 | 0 | 18 | 163 | 166 | 166 | 200:90 | 200; 30 线程×3 轮同步配额竞争 |
| concurrency | `POST /cloud/upload/init (cap race)` | 12 | 0 | 162 | 174 | 174 | 174 | 200:5/429:7 | 12 线程；预期 5×200+7×429（429 Ignore Status）；analyzer cap gate |

> SLO 门限：overall error ≤1%，overall p95 ≤2000ms，单 label p95 ≤3000ms，overall p99 ≤5000ms。load：19/19 PASS；stress：**1 项 FAIL（GET /cloud/search label p95）**；concurrency：10/10 PASS。

### 4.2 media（单次功能走查，逐 label；20 labels / 23 samples）

除 `GET /cloud/video/{uuid}/hls (media poll)` 为同一轮询循环 4 次采样外，其余 19 个 label 均 **n=1**：表中 ms 是该次唯一实测值，**不是 p50/p95 分位数，不能当性能百分位**。第 4 列标出是否映射到 app-cloud 路由；标“MinIO 数据面/外部”的不计入 74 路由覆盖。

| label | n | 实测 ms（单次） | 映射 app-cloud 路由 | codes | 说明 |
|---|---:|---:|---|---|---|
| `DELETE /cloud/trash/{uuid} (media doc purge)` | 1 | 57 | `DELETE /cloud/trash/:upload_uuid` | 200:1 |  |
| `DELETE /cloud/trash/{uuid} (media video purge)` | 1 | 61 | `DELETE /cloud/trash/:upload_uuid` | 200:1 |  |
| `DELETE /cloud/video/{uuid} (media doc trash)` | 1 | 23 | `DELETE /cloud/video/:upload_uuid` | 200:1 |  |
| `DELETE /cloud/video/{uuid} (media video trash)` | 1 | 14 | `DELETE /cloud/video/:upload_uuid` | 200:1 |  |
| `GET /cloud/video/{uuid} (media detail)` | 1 | 3 | `GET /cloud/video/:upload_uuid` | 200:1 |  |
| `GET /cloud/video/{uuid}/hls (media poll)` | 4 | p50 4 / p95 6 / p99 6 | `GET /cloud/video/:upload_uuid/hls` | 200:4 |  |
| `GET /cloud/video/{uuid}/preview (media doc)` | 1 | 4 | `GET /cloud/video/:upload_uuid/preview` | 200:1 |  |
| `GET /cloud/video/{uuid}/preview (media video)` | 1 | 6 | `GET /cloud/video/:upload_uuid/preview` | 200:1 |  |
| `GET /cloud/video/{uuid}/raw (media doc)` | 1 | 4 | `GET /cloud/video/:upload_uuid/raw` | 200:1 |  |
| `GET /cloud/video/{uuid}/raw (media raw)` | 1 | 3 | `GET /cloud/video/:upload_uuid/raw` | 200:1 |  |
| `GET HLS first segment (media)` | 1 | 77 | MinIO 数据面（非路由） | 200:1 | 匿名 MinIO GET seg-00000.ts（266,396B，首字节 0x47），非 app-cloud 路由 |
| `GET HLS playlist (media)` | 1 | 212 | MinIO 数据面（非路由） | 200:1 | 匿名 MinIO GET index.m3u8（172B），非 app-cloud 路由；未走 OpenResty token |
| `GET presigned raw URL (media doc)` | 1 | 117 | MinIO 数据面（非路由） | 200:1 | MinIO presigned GET，非 app-cloud 路由；字节相等 |
| `GET presigned raw URL (media download)` | 1 | 122 | MinIO 数据面（非路由） | 200:1 | MinIO presigned GET（JSR223），非 app-cloud 路由；字节与 fixture 相等 |
| `POST /cloud/upload/init (media doc)` | 1 | 114 | `POST /cloud/upload/init` | 200:1 |  |
| `POST /cloud/upload/init (media video)` | 1 | 114 | `POST /cloud/upload/init` | 200:1 |  |
| `POST /cloud/upload/{uuid}/complete (media doc)` | 1 | 91 | `POST /cloud/upload/:upload_uuid/complete` | 200:1 |  |
| `POST /cloud/upload/{uuid}/complete (media video)` | 1 | 91 | `POST /cloud/upload/:upload_uuid/complete` | 200:1 |  |
| `PUT presigned chunk (media doc)` | 1 | 380 | MinIO 数据面（非路由） | 200:1 | MinIO 数据面直传，非 app-cloud 路由；186B PUT |
| `PUT presigned chunk (media video)` | 1 | 379 | MinIO 数据面（非路由） | 200:1 | MinIO 数据面直传，非 app-cloud 路由；254,224B 全量 PUT |

整体 4.14s / 5.56 req/s / overall p95 379ms / p99 380ms（被 379ms/380ms 的两次 MinIO PUT 主导）；23/23 状态 200；analyzer 43/43 PASS。

### 4.3 journey（单次功能走查，80 labels / 80 samples）

全部 80 个 label 均 **n=1**（1 线程×1 loop 顺序走查），因此 summary.txt 中每个 label 的 p50=p95=p99=该次 elapsed，**不是负载分位数**。完整 80 个 label→路由映射与实测值见第 3 节逐接口表；不映射到 app-cloud 路由的 6 个 label 单列如下：

| 非路由 label | 实测 ms（n=1） | 说明 |
|---|---:|---|
| `GET presigned ref URL (journey)` | 48 | MinIO presigned PUT/GET 数据面（JSR223 真实字节，URL=null），不计入路由覆盖 |
| `GET presigned share URL (journey)` | 86 | MinIO presigned PUT/GET 数据面（JSR223 真实字节，URL=null），不计入路由覆盖 |
| `PUT presigned chunk (journey A)` | 298 | MinIO presigned PUT/GET 数据面（JSR223 真实字节，URL=null），不计入路由覆盖 |
| `PUT presigned chunk (journey MP4 C)` | 48 | MinIO presigned PUT/GET 数据面（JSR223 真实字节，URL=null），不计入路由覆盖 |
| `PUT presigned chunk (journey MP4)` | 47 | MinIO presigned PUT/GET 数据面（JSR223 真实字节，URL=null），不计入路由覆盖 |
| `PUT presigned chunk (journey note)` | 69 | MinIO presigned PUT/GET 数据面（JSR223 真实字节，URL=null），不计入路由覆盖 |

**journey 最慢 15 个 label（均为单次实测 ms）：**

| 排名 | label | ms | 映射路由 |
|---:|---|---:|---|
| 1 | `PUT presigned chunk (journey A)` | 298 | MinIO 数据面 |
| 2 | `POST /cloud/folders (journey root)` | 174 | `POST /cloud/folders` |
| 3 | `GET presigned share URL (journey)` | 86 | MinIO 数据面 |
| 4 | `POST /cloud/upload/{uuid}/complete (journey A)` | 71 | `POST /cloud/upload/:upload_uuid/complete` |
| 5 | `PUT presigned chunk (journey note)` | 69 | MinIO 数据面 |
| 6 | `GET presigned ref URL (journey)` | 48 | MinIO 数据面 |
| 7 | `POST /cloud/upload/{uuid}/complete (journey note)` | 48 | `POST /cloud/upload/:upload_uuid/complete` |
| 8 | `POST /cloud/video/{uuid}/share (journey)` | 48 | `POST /cloud/video/:upload_uuid/share` |
| 9 | `PUT presigned chunk (journey MP4 C)` | 48 | MinIO 数据面 |
| 10 | `PUT presigned chunk (journey MP4)` | 47 | MinIO 数据面 |
| 11 | `GET /cloud/s/{token}?code=2468 (journey info)` | 46 | `GET /cloud/s/:token` |
| 12 | `PATCH /cloud/shares/{id}/code (journey)` | 43 | `PATCH /cloud/shares/:share_id/code` |
| 13 | `GET /cloud/s/{token}?code=0000 (journey wrong code)` | 42 | `GET /cloud/s/:token` |
| 14 | `POST /cloud/trash/batch-restore (journey B,C,D)` | 41 | `POST /cloud/trash/batch-restore` |
| 15 | `POST /cloud/upload/{uuid}/complete (journey MP4 C)` | 40 | `POST /cloud/upload/:upload_uuid/complete` |

整体 4.49s / 80 样本 / 0 err / 17.80 req/s / overall p50 14ms、p95 69ms、p99 298ms；状态码 200×70、201×7、403×1（错 code）、404×2（已删 workspace、已撤销分享），全部按 Ignore Status 计 success=true；analyzer 163/163 PASS。**单次冷/热混合串行走查，不能代表并发吞吐或 p95 SLA。**

### 4.4 五个场景总览（实测）

| 场景 | 时间窗（+08:00） | samples | errors | 吞吐 | overall p50/p95/p99 | analyzer | 性质 |
|---|---|---:|---:|---:|---|---|---|
| load-20x60 | 21:47:22.488–21:48:20.869 (58.38s) | 21,180 | 0 | 362.79 req/s | 5 / 136 / 1119 ms | **PASS 19/19** | 20 线程×60s 加权读混流+空文件夹生命周期；统计性负载 |
| stress-100x120 | 21:56:26.855–21:58:26.794 (119.94s) | 72,237 | 0 | 602.28 req/s | 6 / 386 / 3074 ms | **FAIL 1/15**（search p95 3690>3000） | 100 线程×120s 只读 ramp；统计性负载 |
| concurrency-30x3-12x1 | 21:47:01.623–21:47:02.446 (0.82s) | 102 | 0 | 123.94 req/s | 32 / 164 / 174 ms | **PASS 10/10** | 30×3 quota stampede + 12×1 upload-init cap race；统计性竞争（短窗） |
| media-10102 | 22:39:42.570–22:39:46.710 (4.14s) | 23 | 0 | 5.56 req/s | 57 / 379 / 380 ms | **PASS 43/43** | 1 线程×1 loop 两条链路并行（media-video/media-doc）；单次功能 |
| journey-10101 | 22:47:32.746–22:47:37.240 (4.49s) | 80 | 0 | 17.80 req/s | 14 / 69 / 298 ms | **PASS 163/163** | 1 线程×1 loop 顺序 80 步；单次功能 |

> overall p50 由 JTL elapsed 全量重算；load/stress/concurrency 的 overall p95 取自 summary.txt 的 SLO 行（136/386/164ms），media/journey 为 summary.txt 的 p95/p99（379/380、69/298）。时间窗由 JTL timeStamp 换算（+08:00）。

## 5. 残留缺口与下一步

### 5.1 未压测 / 仅单次样本 / 能力依赖（按优先级）

1. **AI 能力依赖（owner 3 + internal 4）**：`GET /cloud/video/:upload_uuid/summary`、`GET /cloud/video/:upload_uuid/similar`、`GET /cloud/search/semantic` 与 internal `summary`/`similar`/`document-text`/`kg/documents`/`kg/document` 在 bench 中不可用（`APPCLOUD__PIPELINE__ENABLED=false`、`MONGO__URI=""`、无 app-ts）。它们只有 fake 端口 HTTP 功能测试（B），**没有真实 embedding/LLM/Mongo 链路的功能或性能数据**；摘要质量、语义召回、RAG 质量完全不在本覆盖范围。
2. **internal 19 条完全没有 JMeter 数据**：其中 14 条是 `apikey + ?uid=` M2M，5 条是 ops/admin（`minio/events` Bearer、`orphans` Bearer、`reconcile` ?uid、`admin-review` Bearer）。bench 计划不向 `/internal/*` 发请求，也没有配置内部/审核 token、webhook 触发与 admin 控制台流量；如要端到端容量结论，需单独的 internal 负载场景（至少覆盖 files/folders 热路径、reconcile/orphans 任务耗时、MinIO 事件洪峰），并明确凭证隔离。
3. **`hls/retry` 有深 HTTP 测试但无 JMeter**：真实 ffmpeg 测试覆盖 ready 重打包/失败重试/unsupported/越权/token 撤销；bench media 只覆盖“成功观看 + HLS poll”。若要压测，需构造坏源/失败作业与人工重试触发，不适合直接复用当前 media 夹具。
4. **仅单次功能的 41 条**：写路径（`presign`、`heartbeat`、`resume`、所有 shares/refs/workspaces、batch、restore、purge 等）每个 label 只有 1 次（HLS poll 4 次同一循环）。**无并发、无重试、无错误注入、无大对象/大批量、无长时间 soak**；不能据此声称这些接口的 p95/吞吐/SLA。
5. **有统计负载的 9 条也有边界**：`POST /cloud/folders` 与 `DELETE /cloud/folders/:folder_id` 只在 load（20 线程，996/995 样本）出现，stress 权重为 0；concurrency 窗口仅 0.82s（quota stampede 90 样本，1 轮）；quota/catalog 来自 httptest pay stub（不是真实 app-pay，失败 fail-open 语义另当别论）；load/stress 仅 100 个种子 uid 的小数据量（每 uid 约 120 行），无更大规模/冷缓存/多实例。
6. **`GET /cloud/search` 的尾延迟是明确回归点**：stress p95 3690ms > 3000ms label SLO（p99 5147ms、max 7543ms），load p95 1283ms/p99 1667ms；0 errors 掩盖了 SLO 失败。需先处理（查询/索引/缓存/限流）或重新校准 SLO，再重跑 stress 并以 analyzer 退出码为门。
7. **`GET /health`、`GET /metrics` 仅契约/形状（C）**：health 只断言 200 + status/service；metrics 只断言 200 + Content-Type + 出现 `go_goroutines` 或 `appcloud_`。没有指标值/inc 断言、没有抓取耗时；Prometheus 抓取不在 JMeter。
8. **`process`/`reprocess` 的覆盖止于入队**：HTTP 测试断言 DB `vectorizable/vector_status`、`cloud_vector_task` 优先级、冷却 409；JMeter 只断言 200/返回字段。**没有一次真正的切块→embedding→向量入库→摘要成功链路**；`APPCLOUD__PIPELINE__ENABLED=false` 下属于能力缺口，不是“已验证 AI 入库”。
9. **HTTP 测试本身的可移植性/盲区**：HLS 测试在无 ffmpeg/ffprobe 的机器会 `t.Skip`（本次 0 skip 已执行；CI 无媒体工具链时覆盖会静默降为 0）；`newCloudEnv` 使用内存 SQLite + fake S3 + miniredis + pay stub（真实 MinIO SDK 只指向 fake endpoint）；真实 MySQL 的 2 个迁移守卫需 `APPCLOUD_TEST_MYSQL_DSN`，本次 SKIP；未做 `go test -race`、未收集覆盖率、无 fuzz/property；`TestProtectedRoutesReachableWithValidUID` 只断言空盘契约状态（多为 404/422），happy 行为依赖各 `happy_*` 测试。
10. **bench 未覆盖的边角（在 README 已声明，本次复核仍成立）**：>10MiB 多分片/PartNumber、5GiB 大文件、上传中断恢复/大小与 MIME 不匹配（HTTP 测试有负例，JMeter 无）、分享过期边界/maxDownloads 耗尽/moderation banned/admin 审核、无 code 文件分享、带 code 文件夹分享、验证码/风控、docx/xlsx/pptx/PDF 解析/OCR、图片/Office 预览、markdown 的 preview/raw。
11. **网关/浏览器完全不在内**：APISIX forward-auth/key-auth/限流与路由重写、OpenResty 前缀与 TLS、HLS token cookie 播放（media 直接匿名 GET MinIO 公开 `hls/*` 前缀）、HLS.js/MSE、ABR/多码率（默认 640x360 单码率；HTTP HLS 测试也 `ABR=false`）、Range/seek、封面/缩略图渲染均未验证。**本报告的“通过”只针对 app-cloud 直连 HTTP 层。**

### 5.2 建议的下一步（按性价比）

1. **先修/复测 search 尾延迟**：定位 stress 下 `GET /cloud/search` p95 3690ms（p99 5147ms）的瓶颈（全表 LIKE/缺索引/缓存未命中/查询串长度），设目标后重跑 `stress-100x120`，并保留 analyzer 退出码 0 的新产物；同步在 README 引用新结果，避免“0 errors 即通过”的误读。
2. **为写路径补统计性负载**：至少为 `POST /cloud/upload/init`→`presign`→`complete`、`POST /cloud/s/:token/access`（attest+access+MinIO 下载）、`GET /cloud/video/:uuid/preview`、`GET /workspaces/:id/files` 增加小并发/重复轮次（例如 20 线程×60s 或 200 次循环）与错误率/超时门限；单次 journey 仅作为功能验收。
3. **能力依赖接口单独列门禁**：若产品需要 summary/similar/semantic 的性能承诺，起真实 app-ts + Mongo 的 staging，增加小样本功能+延迟基线（并明示模型/索引版本）；否则在接口级 SLO 中将其标为“无性能承诺”，而不是默认被 50/74 的覆盖率掩盖。
4. **internal/ops 单独场景或显式豁免**：为 `GET /internal/cloud/files`、`GET /internal/cloud/folders`、`POST /internal/cloud/files` 等 M2M 热路径加 apikey 负载；为 reconcile/orphans 加任务耗时与并发互斥；admin preview 用 review token 做小样本。若确定不纳入，写入“内部面不承诺对外 SLA”的豁免说明。
5. **把 HLS 重试与失败注入纳入 bench**：复用 bad-source fixture 或测试钩子触发 failed→retry→failed/ready，记录重试次数与耗时；HLS 测试在 CI 缺失 ffmpeg 时用显式失败而非静默 skip（或单独 job 保证 0 skip）。
6. **测试工程**：`go test -race ./tests -count=1`（及受影响 internal 包）纳入 CI；设置 `APPCLOUD_TEST_MYSQL_DSN` 让 2 个真实 MySQL 迁移守卫执行；采集路由覆盖（`go test -coverprofile` + 按 handler 的覆盖报告，而非仅行覆盖）；为 `/metrics` 增加关键指标值断言；对 `quota` 使用真实 app-pay staging 或契约 stub 明确边界。
7. **超时/重试/长时间**：增加 30–60 分钟 soak（内存增长、goroutine 泄漏、Redis/DB 连接池）、多实例（同一 Redis/MySQL 下并发创建/删除、HLS token 撤销）和故障注入（MinIO/Redis/pay/app-ts 超时）——这些是本轮所有结果均未包含的。

### 5.3 复算与证据路径

- 路由清单：`app-go/app-cloud/tests/route_inventory_test.go`（`routeManifest` 74；`TestRouteInventoryMatchesManifest`、`TestRouteCountArithmetic`）。
- 契约矩阵：`app-go/app-cloud/tests/route_contract_test.go`（PR/PV/IG/SC/MC/OA/RC/ARC/HM）；`internal/router/admin_review_test.go`。
- 全链路/功能测试：`tests/happy_*.go`、`tests/router_ai_test.go`、`tests/document_text_test.go`、`tests/kg_documents_test.go`、`tests/internal_folders_test.go`、`tests/hls_queue_test.go`、`tests/hls_lazy_test.go`（后两者是服务级非 HTTP，未计入路由覆盖）。
- 压测原始数据（每个目录均含 `results.jtl`、`summary.txt`、HTML 与 `jmeter.log`）：`app-go/app-cloud/bench/results/load-20x60/`、`stress-100x120/`、`concurrency-30x3-12x1/`、`media-10102/`、`journey-10101/`。
- 本次数值由 Python 3.12 stdlib 解析 JTL 重算：逐 label 的 n/err/codes 与 `summary.txt` 核对一致；overall p95/p99/吞吐/窗口取自 `summary.txt`（load 136ms、stress 386ms、concurrency 164ms；media 379/380ms、journey 69/298ms；window 58.38/119.94/0.82/4.14/4.49s；吞吐 362.79/602.28/123.94/5.56/17.80 req/s）。
- 审计机械校验：74 manifest 路由与表中 74 行一一对应（无重复、无缺失）；表中引用的 63 个测试函数名全部存在于 `*_test.go`（含 `internal/router` 的 2 个 admin guard）；JTL 标签全部实际出现；深度计数 64/8/2、JMeter 覆盖 50/9/41/24 均通过脚本校验。
