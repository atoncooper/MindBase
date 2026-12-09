# 网页端科研 Agent（research）现状说明

> 2026-11-17 ｜ 对应计划：[plan/1.0.21-AcademicResearch](../plan/1.0.21-AcademicResearch/1.0.21-AcademicResearch.md)
> **2026-12 增补**：P1/P2（plan/1.0.25）的写作交付、文献综述、协作与 LLM Autopilot 能力见 [§三·九、P1/P2 能力（2026-12）](#三九p1p2-能力2026-12)。
> 本文替代 docs/academic-agent.md 中已过时的「academic 子 agent」章节；工具/契约细节仍以代码为准。

## 一、定位

网页端科研能力 = **main agent 直接持有的学术工具组** + **科研工作台（frontendv2/research）** + **DAG 计划执行**。

- 不存在独立的 academic 子 agent：src/agent/manifest.ts 只有 note/code/quiz/board；main agent 在 config.academic.enabled=true 时直接获得 academic_* 工具（app-ts/src/agent/main/agent.ts）。
- 学术提示词已合并到 prompts/agents/main.md 的「科研任务 / 科研工作流与人工门禁」两节；旧 prompts/agents/academic.md 已删除。
- 项目上下文经 prompts/chat/academic-context.md 每轮注入（会话可绑定 academic_project_id）。

## 二、工具面

| 工具 | 作用 |
|---|---|
| academic_project | 项目 / 六阶段状态机 / 阶段计划 / 阶段建议 / brief |
| academic_literature | 六源检索（Crossref/OpenAlex/arXiv/PubMed/Europe PMC/Semantic Scholar）、BibTeX/CSL 导入、去重、DOI 核验、BibTeX 导出 |
| academic_manuscript | 文档与章节读写、大纲、Markdown/LaTeX/Word 导出、Word 导入 |
| academic_evidence | 数据集与实验 run 记录（元数据、脚本 hash、产物元数据） |
| academic_experiment | 后台实验提交 / 查询 / 取消（需人工审批） |
| academic_validation | 引用、证据、可复现性校验（导出前门禁） |
| academic_analysis | 由 evidence 生成结果表，写 04_结果 / 覆盖「结果」章节 |
| research_approval | 创建/查看人工审批（AI 不能自批） |
| research_workspace | 学术空间 7 目录树、上传/列表/读取项目文件 |
| plan_and_run | 主 agent 专用 DAG 计划；科研模板带审批暂停节点 |

## 三、门禁矩阵（当前）

| 动作 | 门禁 | 实现 |
|---|---|---|
| 阶段推进 / 改状态 | 软门禁：提示词要求用户明确同意；工作台按钮二次确认 | 服务端不强制，事件审计 |
| 阶段 approved | 只能由用户确认（agent 不自行置位） | 提示词 + 工作台状态按钮 |
| 实验执行 | **硬门禁**：academic_experiment(submit) 必须有已批准实验审批 | tools/academic/experiment.ts |
| 项目内代码执行（run_code/sandbox_bash/sandbox_pwsh） | **硬门禁**：项目会话内需已批准实验，否则工具返回拦截提示 | tools/code/execution-guard.ts + container 注入 |
| 导出 Markdown/LaTeX/Word | **门禁**：默认先 academic_validation，未通过拒绝；force=true 可强制并写 export.forced 事件 | manuscript tool / academic service / manuscript-docx |
| DAG 实验节点 | **暂停**：requiresApproval 节点未批准时计划 status=paused，批准后 resume | agent/dag/runner.ts + /chat/plans/:runId/resume |
| 投稿 | **硬门禁**：POST /academic/documents/:id/submit 要求校验通过 + 消耗一次 submission 审批（一次一用），写 manuscript.submitted 事件 | 路由 academic.ts + manuscript tool submit + approval v2 |

## 三·五、阶段门禁与自动模式（W5）

- 每阶段有交付物门禁（ResearchStageGateService.evaluate）：topic=选题计划全完成；design=设计计划全完成且文献≥3；advise=建议已存且计划全完成；experiment=存在 succeeded run（无 evidence 依赖时退回计划全完成）；writing=至少一份 draft/revision 且非空章节≥3；submission=校验 pass（无 validation 依赖时退回计划全完成）。
- 自动模式 project.autoMode：
  - off：门禁只读，用户手动推进；
  - assist：可读取门禁/自动打勾计划任务，但阶段仍需用户确认；
  - auto：当前阶段门禁 ready 时自动把当前阶段置 submitted、下一阶段置 active（写 stage.updated auto=true 事件）；**approved 永远由用户确认**。
- 计划任务 autoRule：manuscript.section_saved / academic.run_recorded / literature.verified / validation.passed；满足时自动 done=true（doneSource=event），用户已勾选的任务不会被覆盖。
- 接口：GET /academic/projects/:id/gates（只读评估）、POST /academic/projects/:id/gates/sync（同步任务 + autoMode=auto 时推进）；前端概览 Tab 有门禁 checklist、「同步进度」按钮和自动模式选择。

## 三·六、科研规划与文献智能（M1）

- **项目研究信息**：researchQuestion / objectives / keywords / contributions / methodology / ethicsNote / venueRequirements / language / citationStyle；agent 用 academic_project(action=update) 维护，REST 用 PATCH。
- **下一步建议**：规则化 ResearchAdvisorService（不调用 LLM）根据门禁缺口、文献/稿件数量、实验 run、校验报告、截止日期给出最多 3 条 blocker/warning/info 建议；brief 自动追加，工作台概览 Tab 展示并可刷新；接口 GET /academic/projects/:id/next-actions。
- **文献智能**：条目支持 tags / notes / readingStatus / keywords；工具新增 get/update/remove/synthesize（Markdown 综述矩阵）；引用格式 plain/apa/ieee/gb7714（citation-format 服务，供导出/参考文献表复用）。
- **通知**：审批请求/决策与实验完成写入站内通知；GET /academic/notifications + 已读接口；工作台右上角铃铛（前端组件）。

## 三·七、参考文献与投稿包

- 文本 / Word 导出自动追加「参考文献」章节：按项目 citationStyle（plain/apa/ieee/gb7714）渲染项目文献库，已存在同名章节时不重复。
- 投稿包：GET /academic/documents/:id/package → zip（docx + md + tex + references.bib + README），要求校验通过并消耗一次 submission 审批。

## 三·八、版本、审稿回复与 Autopilot

- 文档版本：每次快照 version+1；支持按章节 diff 与回滚（回滚前自动快照当前状态，历史不可变）。
- 审稿回复：粘贴审稿意见 + 回应/修改说明，生成审稿回复信文档（response_letter）。
- Autopilot：项目级 off/assist/auto；assist 只发建议通知，auto 在门禁就绪时自动推进（approved 仍人工）；有每日动作预算与 stop/resume；后台定时 tick（默认 15 分钟），不调用 LLM、不提交实验；概览 Tab 可改模式/预算、立即检查、急停/恢复。
- 科研配额：分析/校验/导出/实验 four kinds，超限返回 429；实验提交先校验配额再消耗审批。
- API 并发：项目/章节写支持 If-Match；事件流支持 offset 分页与 SSE（/events/stream）。
- 观测：/agent/runtime 的 research.counters 输出校验/分析/导出/投稿/autopilot/SSE 计数；分析 Tab 支持 summary/compare 与 SVG 指标对比图。
- 动态 Tab 通过 SSE 实时更新；概览 Tab 支持导出项目备份 JSON（项目/文献/稿件/事件）。
- 项目删除：默认移入回收站（可恢复）；回收站内永久删除会级联清理通知/审批/实验/证据/版本/文献/稿件/事件/工作区/autopilot/planRuns。云盘文件不随元数据删除。

## 三·九、P1/P2 能力（2026-12）

> 2026-12 落地：[plan/1.0.25-Research-P1P2](../plan/1.0.25-Research-P1P2/README.md) 的科研 P1/P2 全量补齐（当前工作区未提交）。

### 0. AI 阶段建议（只读）

- 工作台概览的「阶段建议」不再提供输入框：用户只能点击「AI 生成建议 / 重新生成」，由 `StageAdviceService` 调平台模型生成 3-6 条当前阶段可执行建议，持久化到 `project.advice[stage]` 并写 `advice.generated` 事件；前端用 Markdown 只读渲染。
- 输入上下文：阶段/状态、计划任务、门禁缺口、文献数、稿件章节概况；提示词禁止编造文献/数据/实验结果。
- REST：`POST /academic/projects/:projectId/stage-advice { stage }` → `{ projectId, stage, stageLabel, advice, generatedAt }`；未配置 AI 网关 503、模型失败 502、项目不存在 404。
- 文献库 Tab 同步重构为 4 个内部子 Tab（项目文献 / 在线检索 / 综述筛选 / 全局文献库），顶部摘要栏展示文献数/核验/待读/筛选状态。
> 本节给**能力/运维视角**的清单与边界；REST 契约细节以代码与 [docs/research-ui-api.md](research-ui-api.md) 为准，离线评测见 [docs/research-eval.md](research-eval.md)。
> 配置开关在 `app-ts/config/default.yaml` 的 `academic.p1p2`（`sources` / `screening` / `collab` / `globalLibrary` / `llmAutopilot`）与 `academic.literature.*`（六源默认源、单次上限、礼貌池 `mailto`）；关掉开关只影响新增端点（对应端点返回 503 或未注册 404），不影响 P0 工作台。

### 1. 六源文献检索与引用图

- **检索源**：Crossref、OpenAlex、arXiv、PubMed、Europe PMC、Semantic Scholar；统一映射为 `LiteratureHit`（标题/作者/年份/期刊/DOI/URL/摘要/被引次数），跨源合并后按 DOI（归一化）优先、title+year 兜底去重。
- **降级语义**：多源并发查询，单源失败只在“至少一个源成功”时被丢弃（不整体报错）；全部失败才返回可读错误。客户端单次上限 25，默认 `academic.literature.maxResults`（默认 10）。
- **项目内默认源**：`academic.p1p2.sources` 与 `academic.literature.defaultSources` 合并，先出现者生效；默认 `[crossref, openalex]`。
- **工具面**：`academic_literature(action=search, source|sources)`——单源 `source`（含 auto）或多源 `sources`（最多 6 个，优先于 `source`）。
- **REST**：
  - `GET /academic/projects/:projectId/literature/search?q&sources=a,b&limit&save=true&name`（项目作用域；`save=true` 同时落一条保存检索式）；
  - `POST /academic/literature/search`（项目无关；带 `projectId` + `save=true` 时保存到该项目）；
  - `GET /academic/literature/citation-graph?doi=&limit=` → OpenAlex 引用图 `{ graph: { doi?, workId?, citedBy, references, related } }`。单边失败降级为空数组（不影响整图），根 DOI 解析失败 502；未装配引用图客户端时 503。
- **注意事项**：检索结果一律是**未核验候选**；只有 `verify`（DOI 命中 Crossref 且标题匹配）才置 `verified=true`，正文只允许引用库内 citeKey。

### 2. 保存检索式（可重跑、带版本结果数）

- 存储：`SavedSearch`（`query` / `sources` / `filters` / `resultCount` / `lastRunAt`），按项目归属 owner。
- REST：`GET|POST /academic/projects/:projectId/saved-searches`、`PATCH|DELETE /academic/saved-searches/:id`、`POST /academic/saved-searches/:id/run`。
- 重跑只更新 `resultCount`/`lastRunAt` 并返回本次 hits，**不修改**已保存的表达式；重跑可传 `limit` 收窄（不能覆盖 query/sources）。
- 校验上限：query ≤300 字符、name ≤120、filters ≤20 条（值 ≤200）、单次结果 ≤25。
- 前端：文献库 Tab 的「保存检索」面板（saved-search-panel）。

### 3. 系统综述工作流（纳排 / 多审稿人筛选 / 质量评价 / PRISMA）

- **纳排标准**：`criteria.include` / `criteria.exclude`（每项 ≤500 字符、各 ≤50 条）、`reviewerUids`（≤20）。owner 始终可操作；服务层对非 owner 校验 `reviewerUids`（不在名单 → 403），但项目仓储当前 owner-scoped，非 owner 通常会在项目解析阶段 404（见「已知限制」）。
- **筛选判定**：`stage = title_abstract | full_text`，`decision = include | exclude | maybe`；**exclude 必须带 reason**（≤1000 字符）。判定会尽力回写文献行 `screeningStatus` / `exclusionReason`（title 阶段 include 不覆盖状态，属临时纳入）。
- **质量评价**：`dimensions`（维度名 → 0-5 分，≤30 维）、`overall`、`notes`（≤4000 字符）；`overall` 回写 `literature.qualityScore`。
- **PRISMA 计数**（`GET /academic/projects/:projectId/prisma`）：
  - 字段：`identified` / `deduplicated`（= identified，库本身已去重）/ `screened` / `included` / `excluded` / `fullTextAssessed` / `fullTextExcluded` / `awaiting`；
  - 语义：条目的最终判定取**最高阶段**（有 full_text 判定则用 full_text，否则 title_abstract）；`awaiting = max(0, identified - included - excluded)`；`fullTextAssessed` 为至少一次 full_text 判定的条目数，`fullTextExcluded` 为其 full_text 判定的条目数；
  - 同时返回 `breakdown`（`stage:decision` → 条数，展示用，不是 PRISMA 数字）。
- REST：criteria `GET|POST|PUT`、decisions `GET` + `POST /academic/projects/:id/literature/:literatureId/screening`（兼容旧式 `POST /academic/screening/:literatureId/decision`，projectId 放 body）、quality `GET` + `POST .../literature/:literatureId/quality`。
- 多审稿人：每个 `reviewerUid` 各自记录判定（行身份 = literatureId + stage + reviewerUid）；PRISMA 取该阶段**最新一条**判定，当前不做一致率/仲裁计算。
- 前端：文献库 Tab 的筛选面板 + PRISMA 卡片；`npm run research:eval` 的 prisma 套件用 9 个用例守护计数一致性。

### 4. 叙述式文献综述（LLM，带可校验引用）

- `POST /academic/projects/:projectId/narrative-review { theme?, length?, documentId? }`：
  - `length`：`short`（1500 字符）/ `medium`（3000）/ `long`（6000），或数字 500-8000；超限钳制并 warning；
  - 输入：项目文献库的 title/authors/year/venue/abstract/notes/tags/keywords，最多 40 篇（摘要/notes 在 prompt 内有截断）；
  - 输出：Markdown + `title/theme/length/maxChars/literatureUsed/citations/warnings/basedOnAbstracts`；固定结构建议为 背景 / 主题分节 / 分歧与争议 / 研究空白 / 结论。
- **引用校验**：服务端扫描 `[@citeKey]` 并对照库内 key；未知 key 只进 warning（提示人工核对/删除），绝不静默改写；没有任何可解析引用也会 warning。
- **错误语义**：空库 422；LLM 网关未配置 503；LLM 调用失败/空返回 502。项目事件 `narrative_review.generated` 审计（theme/length/literatureUsed/citations）。
- **全文缺失**：当前文献库只有元数据/摘要，`basedOnAbstracts` 恒为 true，输出始终标注“基于摘要”。
- 前端：新增「综述」Tab（narrative-review-tab）。

### 5. 引用渲染（Markdown / LaTeX / DOCX 一致）

- **可识别语法**：Pandoc `[@key]`、多键组 `[@a; @b]`、LaTeX `\cite{key}` / `\citep{key}`（含可选参数）、旧式 `[key]`；围栏/行内代码里的引用不渲染；`[[fig:...]]`、`[1]`、`[图1]`、Markdown 链接不误判为引用。
- **风格**：`plain` / `numbered` / `apa` / `ieee` / `gb7714`；数值风格渲染为 `[n]` / `[n,m]`，APA 渲染作者-年份（无作者用“标题, 年份”）。
- **编号**：全文按**首现顺序**编号，跨章节复用同一 numbering（先 `numberCitations` 再逐章渲染），所以参考文献表与正文编号始终一致。
- **缺失键**：保留原 token 并写入 `missing` 列表（参考文献表不会出现悬空条目）。
- **LaTeX 目标**：新引用转 `\cite{key}`；正文里既有的 `\cite`、公式/数学环境与百分号/花括号等 raw LaTeX 原样保留，不再整体转义。
- **REST**：`POST /academic/documents/:documentId/render { style?, template? }` → `{ documentId, title, style, template, citations: [{key, number}], figures, markdown, latex }`（非法 style/template → 400）。
- 前端：写作台「插入引用」选择器（citation-inserter）+ 引用表预览。

### 6. 图表实体与交叉引用

- **编号**：图与表**分别**按 `(order, createdAt, key)` 排序编号；导出时生成 `图 N` / `表 N` 标签。
- **交叉引用**：正文 `[[fig:key]]` / `[[table:key]]` 渲染为显示标签；未知 key 保留原文并进 `missing`。
- **REST**：`GET|POST /academic/projects/:projectId/figures`、`GET|POST /academic/documents/:documentId/figures`、`PATCH|DELETE /academic/figures/:figId`；`key` 只允许 `[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}`，title ≤300、caption ≤4000。
- **导出**：Markdown 输出图片/表格块 + 图注；LaTeX 输出 figure/table 环境（`\includegraphics` / `snippet` 原样）；DOCX 目前只写编号/图注/题注文本（图片不嵌入，见「已知限制」）；render 响应返回带编号的 figures 供前端引用列表使用。
- 前端：写作台图表管理器（figure-manager）。

### 7. 期刊 LaTeX 模板与 PDF 导出

- **模板**：`JOURNAL_TEMPLATE_IDS = ieee | acm | elsevier | springer | generic`；未显式传 `template` 时按项目 `targetJournal` 猜测；只转义元数据（标题/作者/关键词），正文原样注入（raw LaTeX、公式、`\cite` 均保留）。
- **PDF**：`GET /academic/documents/:documentId/export/pdf?force=` → DOCX buffer 交给 office 渲染器（LibreOffice 或 Gotenberg）转 PDF；导出前走校验门禁（`force` 可强制并写 `export.forced` 审计）；PDF 不可用/渲染器未装配 → 503，**绝不伪造** PDF；消耗 `academic_export` 配额。
- 前端：写作台「导出 PDF」按钮（未启用时展示原因）。

### 8. 投稿合规检查（venueRequirements → 检查报告）

- **要求解析**：从项目 `venueRequirements` 自由文本解析字数上下限、页数上下限、图/表上限、参考文献上下限、引用风格（plain/apa/ieee/gb7714）、是否双盲、数据可用性/利益冲突/CRediT 声明；显式 `requirements` 按字段覆盖解析值。
- **检查项**：`word-count` / `page-estimate` / `figure-count` / `table-count` / `reference-count` / `reference-format` / `citation-style` / `anonymization` / `data-availability` / `conflict-of-interest` / `credit` / `required-sections`。
- **状态语义**：`pass` / `warn`（≥90% 上限等接近阈值）/ `fail` / `skip`（未设置规则）；`passed = 无 fail`，warn 不阻断。
- **metrics**：wordCount（CJK 逐字、拉丁按词）/ estimatedPages（默认 500 字/页）/ figureCount / tableCount / referenceCount / citationCount；页数/图表数在无实体行时回退统计正文 token。
- **REST**：`GET|POST /academic/documents/:documentId/compliance`（body 可传 `requirements`、`wordsPerPage`）。
- 前端：写作台「文档检查」面板（document-checks）展示分组检查与通过状态；导出门禁提示复用同一报告语义。

### 9. 模拟审稿（LLM，五维意见 + rebuttal 建议）

- `POST /academic/documents/:documentId/review-simulation` → 五个固定维度：`method` / `statistics` / `novelty` / `reproducibility` / `expression`；每维 `score`（1-10）、`summary`、`issues`、`suggestions`，另附 rebuttal 建议。
- **只出意见，不改稿**：模型返回结构化问题与改进方向，绝不回写正文。
- LLM 网关缺失 503；消耗 `academic_analysis` 配额（超限 429）。
- 前端：写作台「模拟审稿」卡片。

### 10. 语言检查与库内近似查重（本地、确定性）

- `POST /academic/documents/:documentId/language-check`：**不调 LLM、不出网**。
  - 学术风格 lint：长句、被动语态、重复词、术语不一致、中英混排空格、引用密度等类别，逐条给 `severity`（info/warning）与章节定位/excerpt；
  - 近似查重：与项目文献库摘要（无摘要用标题）做字符 n-gram Dice 相似度，返回 top-N。**只是“是否抄了库内摘要”的预检，不是查重结论**，不能替代全文查重。
- 输出 `report`（issues/similarity/summary）供写作台展示；前端「语言检查」面板。

### 11. 全局文献库与 RIS/CSL（Zotero 兼容）

- **项目库导出**（已落地）：`GET /academic/projects/:projectId/export/library?format=ris|csl` → RIS（Zotero/EndNote 兼容）或 CSL-JSON（Zotero 导入）文本附件；空库导出空文件，非法 format 422。
- **跨项目全局文献库**（后端已落地，`academic.p1p2.globalLibrary`，默认开）：
  - `GET /academic/library` → `{ entries, total, projects }`：聚合当前 uid 所有未删除项目的文献库，按 `literatureDedupeKey`（DOI 优先、否则 title+year）跨项目去重；每条给代表行 + `projectIds/projectTitles`（同一条在多项目时用于展示/复制），`verified` = 任一项目已核验；服务层支持 `q` / `projectId` / `limit` / `offset` 过滤分页；
  - `POST /academic/library/import`：粘贴导入 BibTeX / RIS / CSL-JSON（`format` 可省略 = 自动嗅探；正文 ≤1,000,000 字符、单次 ≤2000 条；`content`/`text` 两种字段名均接受）；返回 `imported/duplicates/skipped/total/entries`，去重沿用项目库规则（重复项不新建行）；
  - `GET /academic/library/export?format=bibtex|ris|csl`：按去重后的全局库导出文本附件；
  - `POST /academic/library/copy`：把源项目条目复制到目标项目（`fromProjectId` / `toProjectId` / `refs`（id/citeKey/DOI，≤500 条）；返回 `requested/copied/duplicates/missing/entries`，目标项目内按同一去重规则判重）。
  - 前端：全局文献库面板（`global-library-panel`，经 `lib/api/academic.ts`）；preview/分页与字段映射以最终联调代码为准（服务契约见 `services/research/global-library.ts`、路由见 `routes/academic-library.ts`）。
- **Zotero**：只支持文件级导入导出，**未接 Zotero Web API**（无账号授权/自动同步）。

### 12. LLM Autopilot（建议模式，永不自动执行）

- 在既有确定性 Autopilot（off/assist/auto，§三·八）之上新增 `mode = off | suggest`：
  - `GET /academic/projects/:projectId/autopilot/llm` 读状态（enabled/mode/budget/actionsToday/day/lastActions/lastTickAt）；
  - `PUT /academic/projects/:projectId/autopilot/llm` 改 mode/budget（budget 1-100，`maxActionsPerDay` 为别名）；
  - `POST /academic/projects/:projectId/autopilot/llm`（别名 `/tick`）触发一次建议生成。
- **硬安全不变量**：tick 只读项目状态（阶段/门禁只读评估/近期事件/文献数），**不执行实验、不推进阶段、不写 approved、不消耗审批**；门禁只 `evaluate` 不 apply。
- 每次最多 5 条建议（title/reason/risk/requiresApproval/action），建议存**进程内存**（重启丢失）+ 项目事件审计，不写入项目记录；enabled=false 时 503，预算用完 tick 跳过（`skipped=true` 带 reason）。
- 与确定性 Autopilot 的关系：LLM 建议不改变 `project.autoMode` 的推进行为；确定性循环仍按原逻辑只发建议/在门禁就绪时自动推进（approved 仍人工）。
- 前端：概览 Tab 的 LLM Autopilot 卡片（autopilot-llm-card）。

### 13. 协作：成员角色 / 章节评论 / 只读分享链接

- **成员角色**：`owner` / `editor` / `reviewer` / `viewer`；owner 为项目所有者（隐含，无需 member 行）。成员管理与分享链接仅 owner 可写（非 owner 尝试 → 403）；项目/成员解析失败统一 404（不泄露存在性）。
- **章节评论**：`documentId` / `sectionKey` / `anchor`（选中文本，≤1000 字符）/ `body`（≤5000 字符）；所有角色可读，`viewer` 只读（写评论 403），owner/editor/reviewer 可写；支持 resolve 与删除。
- **只读分享**：`token`（全局唯一）+ `mode=read` + 可选 `expiresAt`（`ttlHours=0`/缺省 = 永久，上限 1 年）。`GET /academic/shared/:token` **免登录**返回白名单快照：项目元数据 + 文档章节 + 文献元数据；不含 uid/事件/计划/建议/notes；未知/已撤销/已过期一律 404。
- REST：`GET|POST /academic/projects/:projectId/members`、`DELETE .../members/:memberUid`、`GET|POST /academic/projects/:projectId/comments`、`POST .../comments/:commentId/resolve`、`DELETE .../comments/:commentId`、`GET|POST /academic/projects/:projectId/shares`、`DELETE .../shares/:token`。
- 前端：新增「协作」Tab（collab-tab）。

### 已知限制（2026-12）

| 限制 | 说明 / 影响 |
|---|---|
| 无全文 | 文献库仅存元数据/摘要（可带 `fullTextUrl` 链接），不下载/解析 PDF 全文；叙述式综述恒 `basedOnAbstracts=true`；语言查重只与库内摘要/标题比对，不能替代全文查重。 |
| DOCX 图片未嵌 | Word 导出的图表章节只有编号/图注/题注文本，图片二进制不嵌入（Markdown 可带图片链接、LaTeX 可 `\includegraphics`；PDF 由 DOCX 转出，图片同样缺失）。 |
| Zotero API 未接 | 只有 RIS/CSL-JSON/BibTeX 文件导入导出（项目库 + 跨项目全局库），无 Zotero 账号授权与自动同步；全局库前后端字段若在收尾联调中有调整，以代码为准。 |
| 非 owner 筛选受限 | screening 仓储契约仍是 owner-scoped（无 project→owner 反查），非 owner 审稿人即使列入 `reviewerUids` 也可能无法解析项目；成员评论/分享走协作域反查，不受此限。 |
| 公开分享页只读 | `/academic/shared/:token` 白名单只读快照，不能评论/编辑/下载原始文件；撤销或过期即 404。 |
| PDF/渲染依赖环境 | PDF 需要 LibreOffice 或 Gotenberg 装配；未装配时端点 503（不伪造产物）。 |

### 离线评测

- `cd app-ts && npm run research:eval`：38 个离线用例（引用渲染 12 / 合规 17 / PRISMA 9），失败 exit 1；指标与扩展方式见 [docs/research-eval.md](research-eval.md)。
- 单测：`test/research/research-citation-render.test.ts`、`test/research/research-compliance.test.ts`、`test/research/research-screening.test.ts`、`test/research/research-eval.test.ts`（golden path）。

---

## 四、DAG 计划与审批暂停

- plan_and_run 的工具白名单由 app-ts/src/agent/dag/allowed-tools.ts 统一解析：基础配置 agent.plan.allowedTools + 学术工具包（academic_* / research_workspace / docx_inspect / vector_search），**不包含 run_code 与 sandbox_***（防止绕过实验审批）。
- 内置 template=research_paper 的 7 个节点：选题 → 文献 → 设计 → 实验（requiresApproval）→ 分析 → 写作 → 审查。
- 运行到实验节点：
  1. runner 调用 approvalGate；无已批准实验时创建 pending 审批并暂停；
  2. 计划 run 状态 = paused，节点保持 pending，note 带 approval_id；
  3. 用户在工作台「审批」Tab 批准；
  4. POST /chat/plans/:runId/resume（前端「计划」Tab 的「恢复执行」按钮）继续剩余节点。
- 计划运行落 Mongo（plan_runs），刷新/重启后可恢复；GET /chat/plans 支持项目过滤；运行中/暂停的计划可在「计划」Tab 取消（POST /chat/plans/:runId/cancel）。

### 实验执行硬化（W6）

- 队列：默认同时执行 2 个、未完成（排队+运行）上限 20 个（config academic.experiments）；超出直接拒绝提交，不消耗审批。
- 去重：同项目 + 同语言 + 同代码 hash 在 10 分钟窗口内重复提交会返回已有 experiment_id。
- 取消：排队中的实验可直接取消（不再等待调度）；运行中的取消会中断沙箱。
- 产物：沙箱 artifacts 元数据随 run 持久化，完成时尽力下载并回存 04_结果；stdout/stderr/experiment.json 仍归档。
- 回调：每个实验最多回调一次（持久化 callbackNotifiedAt，重启不重复），每用户每日回调次数有上限；实验生命周期事件写入项目动态。

## 五、推荐使用方式（L2 半自动）

1. 在工作台新建项目 → 对话里让 agent 生成阶段计划（academic_project(plan_set)）。
2. 文献：检索 → add/import → verify；写作：academic_manuscript 建文档/逐节保存。
3. 需要真实代码执行/实验时：让 agent 创建实验审批 → 用户批准 → agent 提交 academic_experiment，实验完成会自动回调继续分析。
4. 导出前让 agent 运行 academic_validation，修正缺失引用/未核验/无效 run 证据后再导出。
5. 阶段完成情况由用户在工作台确认（「概览」推进 / 勾选计划任务）。

## 六、常见问题

- **Agent 说需要审批**：到工作台「审批」Tab 批准实验；批准后重新让 agent 提交或恢复计划。
- **导出被拒绝**：按返回的缺失清单（缺失引用 / 未核验 / 无效 [[run:id]] / 无证据结果章节）修改，或用户明确知情后让 agent 用 force 强制导出（会写审计事件）。
- **DAG 计划卡在等待审批**：批准后点「计划」Tab 的「恢复执行」；仍未批准会再次暂停。
- **沙箱不可用**：沙箱三件套随默认 `docker compose up -d` 启动；sandbox.enabled=false 时 run_code 诚实返回「未配置」，不会伪造结果（详见 docs/code-execution.md）。
- **Mongo 不可达**：学术数据降级到内存（重启丢失），日志有 [BOOT] academic store: memory fallback，生产必须修复。

## 七、相关文档

- docs/research-ui-api.md：工作台 REST 契约。
- docs/research-workspace.md：学术空间目录。
- docs/manuscript-docx.md：Word 导入导出。
- docs/project-files.md：项目文件聚合。
- docs/research-eval.md：科研 P1/P2 离线评测（`npm run research:eval`，指标/用例/扩展方式）。
- docs/academic-agent.md：Phase 1/1.5 历史契约与数据模型（§10 顶部有 2026-12 现状更正块）。
