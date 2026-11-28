# 展品（Showcase）——DB 驱动的首页区块 CMS

> **定位**：用户端（frontendv2）首页的「展品」区块由 **数据库 + 管理后台** 驱动，运营可调整文案、配图 key、CTA、顺序与上下架，无需改代码发版。
> **权威存储**：MySQL 表 `admin_showcase_item`（app-admin 自有表，随迁移创建）。
> **写入口**：仅 app-admin 管理 API（admin 角色）；**读入口**：公开 API `GET /api/showcase/public`（免登录）。
> 关联文档：[app-admin.md](app-admin.md)（服务、账户与审计）。

## 1. 数据模型（admin_showcase_item）

| 列 | 类型 | 约束 / 说明 |
|----|------|------------|
| `id` | bigint PK auto | 自增 |
| `key` | varchar(64) | **唯一 slug**（小写字母/数字/单个连字符，≤64）；创建后不可修改，公开 API 用它做稳定标识 |
| `eyebrow` | varchar(64) | 眉题（区块上方小字），可空 |
| `title` | varchar(255) | 主标题；**允许 `\n` 换行**，前端按行渲染 |
| `description` | varchar(1000) | 描述段落 |
| `bullets_json` | text | JSON 字符串数组，≤8 条、每条 ≤200 字符；对外序列化为 `bullets` 数组 |
| `visual_key` | varchar(32) | 配图 key：`chat` / `pipeline` / `mindmap` / `quiz` / `cloud` / `graph` |
| `cta_label` | varchar(64) | CTA 按钮文案 |
| `cta_href` | varchar(255) | 站内路径（`/` 开头）或 http(s) 地址 |
| `tone` | varchar(8) | 区块底色：`light` / `gray` |
| `flip` | tinyint(1) | 图文左右翻转 |
| `sort_order` | int index | 展示顺序（升序；同值时按 id 升序） |
| `enabled` | tinyint(1) default 1 | 是否在公开 API 中出现 |
| `created_at` / `updated_at` | datetime null | 时间戳 |

**索引**：`uq_admin_showcase_key(key)`、`ix_admin_showcase_sort(sort_order)`。

## 2. 默认播种（幂等）

`internal/infra/mysql.Migrate()` 在 `admin_showcase_item` **为空**时写入 6 条默认展品，匹配当前首页文案；表非空（哪怕运营已改到只剩 1 条）时**绝不覆盖**：

| # | key | visualKey | title | CTA |
|---|-----|-----------|-------|-----|
| 1 | `chat` | chat | 智能问答 | `/chat` |
| 2 | `pipeline` | pipeline | 知识库构建 | `/favorites` |
| 3 | `organize` | mindmap | 整理与组织 | `/notes` |
| 4 | `review` | quiz | 练习与回顾 | `/quiz` |
| 5 | `cloud` | cloud | 云端文档 | `/cloud-drive` |
| 6 | `graph` | graph | 知识图谱 | `/graph` |

tone `light/gray` 与 flip `false/true` 交替。测试 seam：`mysql.SeedShowcaseDefaults()`（守卫测试验证 6 条 + 幂等）。

## 3. 管理 API（app-admin，viewer 读 / admin 写）

错误体统一 `{"detail": 中文}`；鉴权 = `admin_session` 登录（session gate），写操作额外要求 admin 角色。

### 3.1 列表 `GET /api/showcase`（viewer+）

```json
{ "items": [
  { "id": 1, "key": "chat", "eyebrow": "智能问答", "title": "智能问答\n问点什么",
    "description": "...", "bullets": ["...", "..."], "visualKey": "chat",
    "ctaLabel": "开始提问", "ctaHref": "/chat", "tone": "light", "flip": false,
    "sortOrder": 1, "enabled": true,
    "createdAt": "2026-11-29T01:00:00+08:00", "updatedAt": "2026-11-29T01:00:00+08:00" } ] }
```

排序固定 `sort_order ASC, id ASC`（含 disabled 项）。

### 3.2 新建 `POST /api/showcase`（admin）

全量 body（`enabled` 省略时默认 `true`；`tone` 省略默认 `light`）：

```json
{ "key": "chat", "eyebrow": "智能问答", "title": "智能问答", "description": "...",
  "bullets": ["要点一"], "visualKey": "chat", "ctaLabel": "开始提问",
  "ctaHref": "/chat", "tone": "light", "flip": false, "sortOrder": 1, "enabled": true }
```

- `sortOrder` 省略或为 `0` 时追加到末尾（`max(sortOrder)+1`），显式位置由 reorder 维护。
- `key` 重复 → 409 `{"detail":"key 已存在"}`；校验失败 → 400 + 中文原因。
- 成功 200 返回完整 item（含 `id`）。

### 3.3 更新 `PUT /api/showcase/:id`（admin）

全量更新（与创建同一 body）；**`key` 不可修改**（发送不同 key → 400 `key 创建后不可修改`，建议前端编辑页禁用 key 输入）。404 = 展品不存在。

### 3.4 删除 `DELETE /api/showcase/:id`（admin）

物理删除，返回 `{"ok":true}`；404 = 不存在。删除不可恢复，运营删除前请确认（历史文案可查 `admin_audit` 的 `showcase_delete` detail）。

### 3.5 排序 `POST /api/showcase/reorder`（admin）

```json
{ "ids": [3, 1, 2] }
```

- `ids` 必须**精确覆盖当前全部展品**：缺项 / 多项 / 重复 / 未知 id 均 400（防止过期 Tab 覆盖并发编辑）。
- 成功按数组下标写 `sort_order = 1..N`，返回 `{"ok":true}`。

### 3.6 审计

每次写操作落 `admin_audit`：`showcase_create` / `showcase_update` / `showcase_delete` / `showcase_reorder`，`targetType=showcase`，detail 含 id/key（reorder 含 id 顺序），操作人 = 登录管理员。

## 4. 公开 API（frontendv2 使用，免认证）

`GET /api/showcase/public`

- **注册在 session gate 之外**：不读 cookie、不需要 `X-Device-Id`、不校验 Origin（GET），匿名可访问。
- 仅返回 **enabled** 展品，顺序与后台一致。
- **不含** id / sortOrder / enabled / createdAt / updatedAt 等管理字段。

```json
{ "items": [
  { "key": "chat", "eyebrow": "智能问答", "title": "智能问答",
    "description": "...", "bullets": ["..."], "visualKey": "chat",
    "ctaLabel": "开始提问", "ctaHref": "/chat", "tone": "light", "flip": false } ] }
```

> 公开内容均为营销文案，不含账户 / 文件 / 支付等敏感信息；表为空（或全部 disabled）时返回 `{"items":[]}`。

## 5. 前端接入与兜底

### 5.1 管理端（frontend-admin，admin 写 / viewer 只读）

- 请求层：`frontend-admin/src/api/` 新增展品模块（组件**禁止**直接 fetch；统一走 `client.ts`）。
- 页面建议：`/showcase`（或并入内容管理）——列表（按 sortOrder）+ 新建/编辑抽屉（含 bullets 动态行、visualKey 下拉、tone/flip、enabled 开关）+ 上移/下移（本地重排后一次 `reorder`）+ 删除确认。
- 角色：viewer 只读（隐藏写按钮，后端 403 兜底）；错误 `{detail}` 原样展示。

### 5.2 用户端（frontendv2）兜底

- 请求层：`frontendv2/lib/api/showcase.ts`（统一 client；组件禁止直接 fetch）。
- **兜底策略**：接口失败 / 超时 / 空数组时使用内置默认 6 条静态文案（与 §2 一致），保证落地页永不空白；成功时以服务端数据为准。不做 localStorage 持久缓存（避免运营修改长期不生效）。
- 渲染约定：`title` 按 `\n` 拆分多行；`visualKey` 映射到本地插图组件（未知 key 回退 `chat`）；`tone` 决定区块底色；`flip` 控制图文左右；`bullet` 逐条渲染。CTA 站内路径走前端路由，http(s) 外链新窗口打开。

## 6. 运营工作流

1. 登录管理后台 → 展品管理页 → 新建/编辑文案与插图 key；
2. 调整顺序（拖拽或上/下移）→ 保存时提交完整 `ids` 数组；
3. 需要临时下线某区块：`enabled=false`（保留数据，随时恢复）；
4. 文案大改可先复制新 key 创建新展品，确认后删除旧项；
5. 每次变更后刷新用户端首页即可生效（公开 API 无缓存层；如需 CDN 缓存，运营侧需自行刷新）。

## 7. 常见问题

| 现象 | 排查 |
|------|------|
| 公开 API 返回空 | 是否所有展品 `enabled=false`？管理列表确认；表为空是否迁移播种失败（看启动日志 `Migrate`） |
| 修改后首页未变 | 确认保存成功（审计 `showcase_update`）；确认前端请求的是 `/api/showcase/public` 且无旧缓存 |
| reorder 400 | `ids` 未精确覆盖当前集合（并发新增/删除后需重新拉列表） |
| 409 key 已存在 | slug 冲突；key 创建后不可改，换新 key 新建 |
| 400 visualKey/tone | 只接受枚举值（见 §1）；前端下拉应限制 |
