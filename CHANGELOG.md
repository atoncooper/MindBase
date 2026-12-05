# Changelog

本文件记录 MindBase 当前版本的显著变更。格式参照 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)。

> 更早版本的完整记录见 git 历史；本文件只保留本次（2026-11-28）的改动。

## [Unreleased] — 2026-12-05

### Removed（BREAKING）

- **Bilibili 域整体移除**：扫码登录、收藏夹同步/整理、视频与分P、ASR、视频向量化、知识图谱（KG）、知识盲区、收藏夹出题、定时出题执行器（app-task）及相关数据表/集合/网关路由/前端页面全部删除。
  - 登录仅保留：邮箱密码、邮箱验证码、Google OAuth（B 站扫码、手机验证码、微信登录已移除）。
  - 服务：删除 `app-go/app-kg`、app-task 集成与 compose 服务（app-task/app-task-mysql/neo4j）；app-pay 移除 app-task 超时委托（保留 OrderTimeoutJob 兜底关单）。
  - 数据：`collection/favorite_folders/video/video_versions/async_tasks/quiz_task*/task_quiz_*/arc_meta` 及 bilibili/wechat OAuth 凭证由 `db/migrations/*drop_*.sql` 删除；Mongo/Milvus/Neo4j 清理见 `scripts/drop-bilibili-data.sh`。
  - RAG 仅保留云盘文档 collection（`cloud_drive`）；聊天检索只支持调用者云盘范围。
  - 前端删除 `/favorites /blindspot /graph /task-quiz` 等页面与相关 API/组件；文档与 AGENTS.md 改为笔记/云盘/科研边界。
  - quiz 导出格式 BREAKING：CSV/JSONL/SFT 不再包含 `bvid` 字段。

---

## [Unreleased] — 2026-11-28

### Added

- **沙箱依赖安装体验（2026-11-28）**：管理台「安装依赖」从手填 pip spec 升级为**包名搜索 → 选择版本 → 加入待安装**（PyPI 简单索引缓存 + 版本列表 API，首次搜索约数秒、磁盘缓存 24h，支持代理），缺失依赖可一键带入；解析弹窗复用同一选择器。构建日志改为专用查看器：自动滚动/「跳到最新」、ANSI 清理、状态/阶段/构建 ID/耗时头、复制与下载 .log，失败任务保留日志；同时修复 builder 长任务 execd 流中断问题（改为后台执行+轮询，并支持 builder/search 代理）。

- **app-admin 企业级管理员与展品 CMS（2026-11-28）**：
  - 中间件下沉 `internal/infra/`：MySQL 客户端从 `internal/db` 迁移到 `internal/infra/mysql`（Redis/RabbitMQ 后续同样归入 infra；禁止 infra 反向依赖 service/router）。
  - 管理员创建从“建账号”升级为企业标准流程：邀请激活（一次性 72h token）/直接初始密码、姓名/邮箱/部门/职位/备注、状态（active/invited/disabled）、密码策略（≥10 位且 3/4 字符类）、首登改密、登录失败 5 次锁定 15 分钟并支持解锁、重置密码/吊销所有会话、禁用/启用、编辑资料/角色、最后管理员与自我操作保护、全量 `account_*` 审计；新增公开激活页 `/activate?token=`。
  - 首页「展品」介绍由管理台编辑并落库（`admin_showcase_item`，含眉标题/标题/描述/要点/视觉组件/CTA/排序/上下架），新增展品管理页（增删改、上下移排序、启用开关）；`GET /api/showcase/public` + APISIX `/showcase` 公开只读接口；前端首页从 API 加载、失败/为空回退静态文案。

- **Token 统计侧边栏与用量历史（2026-11-28）**：`GET /quota/usage/history?days=14`（usage ledger 按日/模型/用途聚合，匿名与账本缺失降级为空）；聊天/账户页新增「用量统计」右侧抽屉，含 14 天输入/输出折线、模型环形图、用途条形图、窗口额度与 Coding Plan token 卡片（手写 SVG，无新图表依赖）。

- **数学提示词 + Three.js 3D 图形产物（2026-11-28）**：新增 `render_three` 声明式 3D 规格（曲面 z=f(x,y)、参数曲线、空间曲线/点/向量场；服务端与前端双重校验，无任意 JS 执行），前端用 three.js + OrbitControls 渲染可旋转缩放的数学 3D 图形；新增数学专用与 Three.js 专用提示词（含 matplotlib 2D 绘图指引：沙箱预装包 + Agg + `/workspace/analysis/outputs` 输出 PNG）；聊天轨迹条优化（最多 12 个标记、隐藏滚动条、滚轮浏览、悬浮显示消息预览）。

- **沙箱科学栈基线与 matplotlib 2D 出图（2026-11-28）**：硬化运行镜像内置 numpy/pandas/matplotlib（构建期安装、运行期仍禁 pip），
  沙箱 `run_code` 可用 Agg 后端生成 PNG 并以产物卡展示（已端到端验证）；其余依赖仍由管理台包层一键安装。
  同时修复 builder 就绪等待/临时工作区卷与 Windows Docker 端口段配置（40000–48000），并提升沙箱默认资源到 1 CPU/1 GiB。

- **app-admin 集成层重构 + 测试统一（2026-11-28）**：app-cloud / app-sandbox 客户端移入 `internal/integration/{cloud,sandbox}`；app-admin 全部 `_test.go` 迁移到黑盒 `tests` 包（无 internal 测试文件），新增两个客户端错误映射测试，覆盖保持全绿。

- **Smart Sandbox（智能沙箱，2026-11-28）**：管理员治理依赖供应链 + 按 uid 持久工作区 + 产物生命周期。
  - 运行镜像 `mindbase-sandbox-python:3.12-hardened`（去 pip/ensurepip、pip shim、只读 site-packages），用户沙箱**禁止运行期安装**；
    被拦截的安装尝试与执行 stderr 的 `ModuleNotFoundError` 归并记录到 `sandbox_package_event`，管理台可查看热度。
  - 管理台「沙箱 → 依赖管理」：缺失依赖榜单、依赖解析预览（pip --dry-run report）、**一键安装/回滚**（builder 沙箱 +
    `sandbox-packages` 只读包层按 `subPath` 版本化，新 lease 生效），app-sandbox 新增 `/internal/admin/packages*` API。
  - 每 uid 持久命名卷 `sandbox-ws-{uid}` 挂载 `/workspace`（`/code`、`/output` 软链）：跨 lease/沙箱保留，TTL+配额 LRU 回收。
  - MinIO 产物改为 `sandbox/{uid}/{yyyy}/{mm}/{executionId}/{sha16}-名称`，新增 `expires_at/pinned/last_access_at`，
    TTL+每 uid 配额 LRU+孤儿对账 sweeper；遗留无过期时间行自动回填 TTL。
  - 管理台「沙箱 → 存储管理」：工作区/产物用量、临期、按 uid 清理、配额/TTL 说明；遵循 viewer 只读、admin 写 + 审计。

- **推理强度改为连续滑杆**：聊天输入栏推理强度从 min/mid/high/max 四档改为 **0–100 连续拖动**（Codex 风格绿→紫渐变轨道，支持键盘微调与本地持久化，旧值自动迁移）；请求字段 `reasoning_effort` 改为数字（后端兼容旧标签与数字字符串），app-ts 新增 `src/agent/reasoning-effort.ts` 统一归一化并映射到网关枚举，附 `test/reasoning-effort.test.ts`。

- **Coding Plan 轮次 token 计量**：用户自带套餐的轮次也按真实 input/output token 记账（独立 5h/日/月窗口 + 按模型拆分，**不扣平台额度**），`GET /quota/summary` 新增 `codingPlan` 段，账户页展示今日/本月已用 token 并注明不计入平台 Credits。

- **聊天右侧消息历史轨迹条**：新增 `chat-history-rail.tsx`，每条用户消息一个锚点，悬停预览、点击平滑跳转、按滚动位置高亮当前项；窄屏隐藏、不遮挡内容。

- **云盘多选 + 批量操作**：列表/网格/回收站支持 checkbox、ctrl/cmd 切换、shift 连选、全选；新增批量删除/恢复/彻底删除端点（1–200 项、逐项失败隔离，复用单文件语义）；多选分享按同一配置逐文件建链，支持进度、复制与单项重试。

- **管理台 SKU 目录 CRUD**：`pay_product` 成为权威商品表（Flyway V11 幂等播种，app-pay 不再硬编码种子）；app-admin 新增商品增删改查（校验/订单引用安全/双审计），frontend-admin 商品页改为完整 CRUD；新增 `app-go/app-admin/tests/` 黑盒测试包。

### Changed

- **聊天默认模型 = Coding Plan 默认套餐模型**：默认选中启用且 `is_default` 的套餐模型并标注「Coding Plan 默认 · 具体型号」，用户显式选择优先并持久化；显式选「平台默认模型」可覆盖套餐默认。

- **用户端移除沙箱**：删除 `/sandbox` 页面、`components/sandbox/`、`lib/api/sandbox.ts`、导航项与导出（沙箱只服务 agent 的 `run_code`，管理后台 `/sandbox` 控制台保留）。

- **删除确认弹窗改用 MUI 标准组件**：`confirm-dialog.tsx` 直接采用 MUI `Dialog / DialogTitle / DialogContent / DialogActions / Button` 的标准 AlertDialog 写法，去掉渐变、毛玻璃与自定义配色（危险操作使用 MUI 标准 `color="error"` 红色）；「定时任务删除」「Coding Plan 删除」两个原生 `window.confirm` 同步替换。

- **compose 默认启动沙箱**：`app-sandbox`、`sandbox-tls`、`opensandbox-server` 纳入默认 profile，`docker compose up -d` 即启动沙箱（`--profile sandbox` 仍可用于单独拉起），app-ts 的 `run_code` 默认可用。

- **构建健壮性**：`app-cloud` 与 `frontend-admin` Dockerfile 的 Go/npm 镜像源改为可覆盖的 build args（受限网络可指定镜像源重建）。

### Fixed

- **流式空闲超时（不再无限「思考中」）**：新增后端看门狗 `agent.streamIdleTimeoutMs`（默认 120s）与前端客户端兜底（130s）——连续超时无任何 SSE 帧且当前没有工具在执行时，中止本轮并返回明确错误「长时间无输出，已中止」；工具执行期间豁免（长任务仍由 `turnTimeoutMs` 兜底）。附带 `app-ts/test/stream-idle.test.ts`，前端 error 气泡提示可直接重试。

- **云盘视频播放性能**：修复三个叠加根因——① 边缘对 **带 Range 的播放请求**限速（8MiB Range TTFB 2.0–8.4s → 0.03–0.07s，整文件下载仍保留限速兜底）；② HLS token 读错 Redis 库导致已转码视频 `/hls/` 全部 403 并回退原画（修复后 200）；③ 前端把异步转码当播放前置条件、且无状态视频被伪报 `processing` 永久转圈。现在原画立即播放、HLS 懒入队并渐进升级，不再阻塞首帧。
