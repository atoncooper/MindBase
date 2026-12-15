# 科研 P1/P2 离线评测（research eval）

> 2026-12 ｜ 对应计划：[plan/1.0.25-Research-P1P2](../plan/1.0.25-Research-P1P2/README.md) item 15。
> 脚本：`app-ts/scripts/research-eval.ts`；npm script：`research:eval`。
> 评测对象：**引用渲染**、**投稿合规**、**系统综述 PRISMA 计数**。能力清单见 [research-agent.md](research-agent.md) 的「三·九、P1/P2 能力（2026-12）」。

## 一、定位

- **纯离线、确定性**：不访问网络、不调 LLM、不连 Mongo/PostgreSQL/MinIO；直接 import 生产代码里的同一份纯函数（`services/research/citation-render.ts`、`compliance.ts`、`screening.ts` 的 `computePrisma`），不做快照复制。
- **跨用例能力体检**：单测（vitest）守住边界与契约细节；eval 输出可归档的通过率指标，方便改动前后对比回归。
- **不评价 LLM 生成质量**：叙述式综述、模拟审稿等依赖模型的生成能力不在本 eval 范围（需要真实网关且输出不确定）。
- **零副作用**：脚本在 import 应用模块前设置 `LOG__FILE_ENABLED=false`、`LOG__LEVEL=silent`，不写日志文件，`--json` 输出是干净 JSON。

## 二、跑法与退出码

```bash
cd app-ts

# 表格 + JSON 报告
npm run research:eval

# 表格下额外打印每条断言的实际值（排障用）
npm run research:eval -- --verbose

# 只输出 JSON（CI 归档）
npm run --silent research:eval -- --json > research-eval.json

# 等价直跑（不经过 npm，--json 输出同样干净）
node_modules/.bin/tsx scripts/research-eval.ts --json
```

> `npm run` 自身会向 stdout 打印 `> mindbase-app-ts@0.1.0 research:eval` 横幅；需要纯 JSON 时用
> `npm run --silent ...` 或直接 `tsx` 调用。脚本在 Windows（Git Bash）/Linux/macOS 下行为一致。

| 退出码 | 含义 |
|---|---|
| `0` | 全部用例通过 |
| `1` | 至少一个用例失败（或脚本运行异常：import 失败等） |
| `2` | 参数错误（未知 flag） |

运行环境：Node ≥ 22.17，`tsx` 已在 app-ts devDependencies 中；无需任何外部服务。

## 三、指标

| 指标 | 定义 | 通过标准 |
|---|---|---|
| `citationRenderAccuracy` | citation-render 套件通过率（12 用例） | 1.0 |
| `complianceHitRate` | compliance 套件通过率（17 用例） | 1.0 |
| `prismaConsistency` | prisma 套件通过率（9 用例） | 1.0 |
| `overallPassRate` | 全部套件通过率（38 用例） | 1.0 |

JSON 报告形状（字段稳定，可直接 diff/归档）：

```json
{
  "name": "research-eval",
  "plan": "1.0.25-Research-P1P2",
  "offline": true,
  "generatedAt": "2026-12-06T06:26:12.541Z",
  "node": "v22.19.0",
  "suites": [
    {
      "id": "citation-render",
      "title": "引用渲染（citation-render）",
      "total": 12,
      "passed": 12,
      "failed": 0,
      "cases": [
        { "suite": "citation-render", "id": "pandoc-bracket", "title": "Pandoc [@key] 渲染为首现编号", "passed": true, "failures": [] }
      ]
    }
  ],
  "metrics": {
    "citationRenderAccuracy": 1,
    "complianceHitRate": 1,
    "prismaConsistency": 1,
    "overallPassRate": 1
  },
  "totals": { "total": 38, "passed": 38, "failed": 0 }
}
```

`--verbose` 时每个 case 额外带 `notes`（每条断言的实际值）；失败 case 的 `failures` 始终包含期望/实际对照。

## 四、用例清单

### 4.1 citation-render（12）

| 用例 | 覆盖点 |
|---|---|
| `pandoc-bracket` | `[@key]` → 首现编号 `[1]`、citations/missing 形状 |
| `latex-cite-command` | `\cite{key}` / `\citep{key}` 在 Markdown 目标下转编号 |
| `legacy-bracket-key` | 旧式 `[key]` 括号引用 |
| `multi-key-group` | `[@a; @b]` 保持单个编号组 `[1,2]` |
| `apa-author-year` | APA `(Zhang, 2024)` / `(Li & Wang, 2023)` / 无作者条目 `("Third Paper", 2022)` |
| `missing-key` | 缺失键保留原文并进 `missing`，不分配编号 |
| `code-block` | 围栏代码/行内代码里的引用不渲染 |
| `non-citation-brackets` | `[[fig:…]]`、`[1]`、`[图1]`、Markdown 链接不误判 |
| `latex-target` | LaTeX 目标：新引用转 `\cite{key}`，已有 `\cite` 与数学公式原样保留 |
| `latex-unknown-cite` | LaTeX 目标保留未知 `\cite` 并报告 missing |
| `section-numbering` | 全文首现编号；跨章节复用同一 numbering 保持 `[1]/[2]` |
| `style-mapping` | 渲染风格常量、项目风格 ↔ 渲染风格映射、非法风格校验 |

### 4.2 compliance（17）

| 用例 | 覆盖点 |
|---|---|
| `venue-parse-zh` / `venue-parse-en` / `venue-parse-empty` | 中英文期刊要求解析（字数/页数/图表/文献/格式/声明）；空文本 → 空要求 |
| `word-limit-fail` / `word-near-limit-warn` / `word-limit-pass` | 字数超限 fail、≥90% warn、区间内 pass；页数估算不误报 |
| `double-blind-fail` / `double-blind-pass` | 双盲：邮箱/基金/致谢等身份信息命中 fail；干净正文 pass |
| `credit-missing` / `credit-present` | CRediT/作者贡献声明缺失 fail、存在 pass |
| `reference-count-too-few` / `reference-count-pass` | 参考文献数下限 fail/pass；元数据完整时格式检查 pass |
| `figure-count-fail` | 图表实体行计数超上限 fail（metrics.figureCount 一致） |
| `skip-without-requirements` | 未配置要求：规则项 skip、空库 reference warn，`passed=true` |
| `merge-explicit-override` | 显式 requirements 逐字段覆盖解析值 |
| `citation-count-metric` | metrics.citationCount 对引用键去重计数 |
| `required-sections` | 显式 requiredSections 缺失 fail |

### 4.3 prisma（9）

| 用例 | 覆盖点 |
|---|---|
| `empty-library` | 空库 → 全零 |
| `mixed-flow` | 标题/全文混合判定：screened/included/excluded/awaiting/fullText* 一致 |
| `title-exclude-fulltext-include` | 标题排除后全文纳入 → 最终以全文阶段为准 |
| `maybe-only` | maybe 计入 screened，不计 included/excluded |
| `latest-decision-wins` | 同阶段多条判定取最新 |
| `fulltext-stage-wins` | 全文阶段优先于标题阶段（与时间先后无关） |
| `fulltext-maybe-then-exclude` | 全文 maybe → exclude 后 fullTextExcluded 一致 |
| `breakdown-counts` | `decisionBreakdown` 按 stage:decision 计数 |
| `invariants-across-fixtures` | 多组夹具校验不变量：`included+excluded+awaiting=identified`、`deduplicated=identified`、边界非负 |

每个 PRISMA 用例都附带不变量断言（和期望 flow 一起校验），因此“数字算错但碰巧没越界”也会被抓到。

## 五、失败解读与扩展

失败输出形如：

```text
citation-render  pandoc-bracket  FAIL  Pandoc [@key] 渲染为首现编号
      ✗ text：期望 已有研究 [1] 表明。，实际 已有研究 [2] 表明。
```

- `--json` 中 `cases[].failures` 有同样的期望/实际字符串；CI 只解析 `totals/metrics` 即可。
- 失败时先看对应纯函数与单测（`test/research/research-citation-render.test.ts`、`test/research/research-compliance.test.ts`、`test/research/research-screening.test.ts`），eval 与单测共用同一语义。
- 新增用例：在 `scripts/research-eval.ts` 对应 `*Suite()` 的 `cases` 里加一个 `EvalCase`（`id`/`title`/自定义断言），保持确定性（固定夹具、固定时间戳，不做当前时间断言）；用例只调用纯函数，禁止出网/写库。
- 新增套件需同步 `SuiteId`/`MetricId` 与 `buildReport` 的指标汇总。

## 六、与其它测试/文档的关系

| 位置 | 作用 |
|---|---|
| `app-ts/test/research/research-citation-render.test.ts` | 引用渲染单测（边界/回归） |
| `app-ts/test/research/research-compliance.test.ts` | 合规检查单测 |
| `app-ts/test/research/research-screening.test.ts` | 筛选/质量评价/PRISMA 单测 |
| `app-ts/test/research/research-eval.test.ts` | 科研 golden path（项目→文献→证据→稿件→校验→导出） |
| `docs/research-agent.md` | 科研能力现状/P1-P2 章节/已知限制 |
| `docs/research-ui-api.md` | 科研工作台 REST 契约 |

建议在改动 `citation-render.ts` / `compliance.ts` / `screening.ts` 后固定执行：

```bash
cd app-ts
npm run typecheck
npm run research:eval
npx vitest run test/research/research-citation-render.test.ts test/research/research-compliance.test.ts test/research/research-screening.test.ts
```
