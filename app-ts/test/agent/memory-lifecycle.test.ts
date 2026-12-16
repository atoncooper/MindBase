import { describe, it, expect } from "vitest";
import { MemoryMemoryStore } from "../../src/repository/memory/memory-store.js";
import {
  classifyMemoryRelation,
  findMemoryDuplicate,
  memoryTextSimilarity,
  normalizeMemoryTags,
  normalizeMemoryText,
  planMemoryConflicts,
  type MemoryEntry,
  type MemoryRepository,
} from "../../src/repository/memory-store.js";
import { buildMemorySection } from "../../src/context/memory.js";
import {
  createDeleteMemoryTool,
  createListMemoriesTool,
  createSaveMemoryTool,
  createUpdateMemoryTool,
} from "../../src/tools/memory/index.js";
import { ResultCollector } from "../../src/context/types.js";

function makeCtx(uid?: string) {
  return { uid, chatSessionId: "sess-memory", scope: {}, collector: new ResultCollector() };
}

function text(out: string | { content: string }): string {
  return typeof out === "string" ? out : out.content;
}

function makeEntry(id: string, content: string, overrides: Partial<MemoryEntry> = {}): MemoryEntry {
  return {
    id,
    uid: "u1",
    content,
    tags: ["主题"],
    createdAt: 1,
    updatedAt: 1,
    kind: "preference",
    source: "user",
    status: "active",
    ...overrides,
  };
}

describe("memory 纯函数 helper", () => {
  it("文本规范化与标签清理", () => {
    expect(normalizeMemoryText("  用户偏好 深色主题！ ")).toBe("用户偏好深色主题");
    expect(normalizeMemoryText("User Prefers TypeScript")).toBe("userpreferstypescript");
    expect(normalizeMemoryTags([" 主题 ", "主题", "", "  "])).toEqual(["主题"]);
    expect(normalizeMemoryTags(["Theme", "theme"])).toEqual(["Theme"]);
  });

  it("classifyMemoryRelation 区分重复、冲突与独立", () => {
    const pref = { content: "用户偏好深色主题", tags: ["主题"], kind: "preference" as const };
    expect(classifyMemoryRelation(pref, { content: " 用户偏好深色主题！ ", tags: [], kind: "project" })).toBe("duplicate");
    expect(classifyMemoryRelation(pref, { content: "用户偏好浅色主题", tags: ["主题"], kind: "preference" })).toBe("conflict");
    // 无标签时强文本重叠仍判定冲突
    expect(classifyMemoryRelation(pref, { content: "用户偏好浅色主题", tags: [], kind: "preference" })).toBe("conflict");
    // 同类型同标签，即使措辞不同也判定冲突
    expect(classifyMemoryRelation(pref, { content: "以后界面都用浅色", tags: ["主题"], kind: "preference" })).toBe("conflict");
    // 类型不同且文本相似度低：不因共享标签而冲突
    expect(classifyMemoryRelation(pref, { content: "项目使用深色主题", tags: ["主题"], kind: "project" })).toBe("distinct");
    // 类型/标签均不同且文本无关：独立
    expect(classifyMemoryRelation(pref, { content: "用户在杭州工作", tags: ["工作"], kind: "project" })).toBe("distinct");
    // 数字不同的枚举条目保持独立
    expect(
      classifyMemoryRelation(
        { content: "喜欢咖啡的第 0 条", tags: [], kind: "project" },
        { content: "喜欢咖啡的第 1 条", tags: [], kind: "project" },
      ),
    ).toBe("distinct");
    expect(memoryTextSimilarity("用户偏好深色主题", "用户偏好浅色主题")).toBeGreaterThanOrEqual(0.55);
  });

  it("findMemoryDuplicate 与 planMemoryConflicts", () => {
    const existing = [
      { id: "a", content: "用户偏好深色主题", tags: ["主题"], kind: "preference" as const },
      { id: "b", content: "用户在杭州工作", tags: ["工作"], kind: "project" as const },
    ];
    expect(findMemoryDuplicate(existing, "用户偏好 深色主题！")?.id).toBe("a");
    expect(planMemoryConflicts(existing, { content: "用户偏好浅色主题", tags: ["主题"], kind: "preference" })).toEqual(["a"]);
    expect(
      planMemoryConflicts(
        existing,
        { content: "用户在杭州工作", tags: ["工作"], kind: "project" },
        { includeDuplicates: true },
      ),
    ).toEqual(["b"]);
  });
});

describe("MemoryMemoryStore 生命周期", () => {
  it("add 默认元数据为项目事实/助手记录/生效", async () => {
    const store = new MemoryMemoryStore();
    const entry = await store.add("u1", "  用户偏好深色主题  ");
    expect(entry.content).toBe("用户偏好深色主题");
    expect(entry.kind).toBe("project");
    expect(entry.source).toBe("agent");
    expect(entry.status).toBe("active");
    expect(entry.updatedAt).toBe(entry.createdAt);
    expect(entry.tags).toEqual([]);
    expect(entry.supersedes).toBeUndefined();
    const explicit = await store.add("u1", "用户在杭州工作", ["工作"], { kind: "preference", source: "user" });
    expect(explicit.kind).toBe("preference");
    expect(explicit.source).toBe("user");
  });

  it("重复内容原位更新，不产生第二条", async () => {
    const store = new MemoryMemoryStore();
    const first = await store.add("u1", "用户偏好深色主题", ["主题"], { kind: "preference", source: "user" });
    await new Promise((r) => setTimeout(r, 5));
    const again = await store.add("u1", "  用户偏好 深色主题！ ", ["主题"], { kind: "preference", source: "user" });
    expect(again.id).toBe(first.id);
    expect(again.content).toBe("用户偏好 深色主题！");
    expect(again.updatedAt).toBeGreaterThan(first.updatedAt);
    expect(again.createdAt).toBe(first.createdAt);
    expect(await store.list("u1")).toHaveLength(1);
  });

  it("冲突偏好替代旧条目（同标签同类型）", async () => {
    const store = new MemoryMemoryStore();
    const dark = await store.add("u1", "用户偏好深色主题", ["主题"], { kind: "preference", source: "user" });
    const unrelated = await store.add("u1", "用户在杭州工作", ["工作"], { kind: "project", source: "user" });
    await new Promise((r) => setTimeout(r, 5));
    const light = await store.add("u1", "用户偏好浅色主题", ["主题"], { kind: "preference", source: "user" });
    expect(light.supersedes).toEqual([dark.id]);
    const darkAfter = await store.get("u1", dark.id);
    expect(darkAfter?.status).toBe("superseded");
    expect(darkAfter?.supersededBy).toBe(light.id);
    expect((await store.list("u1")).map((e) => e.id).sort()).toEqual([light.id, unrelated.id].sort());
    const all = await store.list("u1", 20, { includeInactive: true });
    expect(all.find((e) => e.id === dark.id)?.status).toBe("superseded");
    expect((await store.search("u1", "主题")).map((e) => e.id)).toEqual([light.id]);
    const section = await buildMemorySection(store, "u1", "主题偏好");
    expect(section).toContain("浅色主题");
    expect(section).not.toContain("深色主题");
  });

  it("同类型同标签、措辞不同也替代旧条目", async () => {
    const store = new MemoryMemoryStore();
    const old = await store.add("u1", "用户偏好深色主题", ["界面主题"], { kind: "preference", source: "user" });
    const replacement = await store.add("u1", "以后界面都用浅色", ["界面主题"], { kind: "preference", source: "user" });
    expect(replacement.supersedes).toEqual([old.id]);
    expect((await store.list("u1")).map((e) => e.id)).toEqual([replacement.id]);
  });

  it("强文本重叠且无标签也判定冲突", async () => {
    const store = new MemoryMemoryStore();
    const old = await store.add("u1", "用户偏好深色主题", [], { kind: "preference", source: "user" });
    const next = await store.add("u1", "用户偏好浅色主题", [], { kind: "preference", source: "user" });
    expect(next.supersedes).toEqual([old.id]);
    expect((await store.list("u1")).map((e) => e.id)).toEqual([next.id]);
  });

  it("不误伤无关记忆", async () => {
    const store = new MemoryMemoryStore();
    const theme = await store.add("u1", "用户偏好深色主题", ["主题"], { kind: "preference", source: "user" });
    const coffee = await store.add("u1", "用户喜欢咖啡", ["饮品"], { kind: "preference", source: "user" });
    const project = await store.add("u1", "项目使用深色主题", ["主题"], { kind: "project", source: "user" });
    const city = await store.add("u1", "用户在杭州工作", ["工作"], { kind: "project", source: "user" });
    const active = await store.list("u1");
    expect(active).toHaveLength(4);
    expect(active.map((e) => e.id).sort()).toEqual([theme.id, coffee.id, project.id, city.id].sort());
  });

  it("数字不同的枚举条目保持独立", async () => {
    const store = new MemoryMemoryStore();
    for (let i = 0; i < 3; i += 1) await store.add("u1", `喜欢咖啡的第 ${i} 条`, [], { kind: "project" });
    expect(await store.list("u1")).toHaveLength(3);
    expect(await store.search("u1", "咖啡")).toHaveLength(3);
  });

  it("update 修改内容、刷新 updatedAt 并隔离 uid", async () => {
    const store = new MemoryMemoryStore();
    const entry = await store.add("u1", "用户偏好深色主题", ["主题"], { kind: "preference" });
    await new Promise((r) => setTimeout(r, 5));
    const updated = await store.update("u1", entry.id, {
      content: "用户偏好浅色主题",
      tags: ["主题", "界面"],
      kind: "preference",
      source: "user",
    });
    expect(updated?.id).toBe(entry.id);
    expect(updated?.content).toBe("用户偏好浅色主题");
    expect(updated?.tags).toEqual(["主题", "界面"]);
    expect(updated?.kind).toBe("preference");
    expect(updated?.source).toBe("user");
    expect(updated?.status).toBe("active");
    expect(updated?.updatedAt).toBeGreaterThan(entry.updatedAt);
    expect(await store.update("u2", entry.id, { content: "篡改" })).toBeUndefined();
    expect(await store.delete("u2", entry.id)).toBe(false);
    expect(await store.get("u2", entry.id)).toBeUndefined();
    expect((await store.get("u1", entry.id))?.content).toBe("用户偏好浅色主题");
    expect((await store.search("u1", "浅色")).map((e) => e.id)).toEqual([entry.id]);
  });

  it("update 触发冲突时替代其他生效条目", async () => {
    const store = new MemoryMemoryStore();
    const a = await store.add("u1", "用户偏好深色主题", ["主题"], { kind: "preference", source: "user" });
    const b = await store.add("u1", "用户喜欢浅色界面", ["界面"], { kind: "preference", source: "user" });
    expect(await store.list("u1")).toHaveLength(2);
    await new Promise((r) => setTimeout(r, 5));
    const changed = await store.update("u1", b.id, { content: "用户偏好浅色主题", tags: ["主题"] });
    expect(changed?.supersedes).toEqual([a.id]);
    const aAfter = await store.get("u1", a.id);
    expect(aAfter?.status).toBe("superseded");
    expect(aAfter?.supersededBy).toBe(b.id);
    expect((await store.list("u1")).map((e) => e.id)).toEqual([b.id]);
    expect((await store.search("u1", "主题")).map((e) => e.id)).toEqual([b.id]);
  });

  it("delete 软删除后不再召回，重复删除返回 false", async () => {
    const store = new MemoryMemoryStore();
    const kept = await store.add("u1", "用户在杭州工作", ["工作"], { kind: "project", source: "user" });
    const removed = await store.add("u1", "用户偏好深色主题", ["主题"], { kind: "preference", source: "user" });
    expect(await store.delete("u1", removed.id)).toBe(true);
    expect(await store.delete("u1", removed.id)).toBe(false);
    expect(await store.delete("u2", removed.id)).toBe(false);
    const deleted = await store.get("u1", removed.id);
    expect(deleted?.status).toBe("deleted");
    expect(await store.search("u1", "主题")).toEqual([]);
    expect((await store.list("u1")).map((e) => e.id)).toEqual([kept.id]);
    const all = await store.list("u1", 20, { includeInactive: true });
    expect(all.find((e) => e.id === removed.id)?.status).toBe("deleted");
    expect(await store.update("u1", removed.id, { content: "恢复" })).toBeUndefined();
    const reborn = await store.add("u1", "用户偏好深色主题", ["主题"], { kind: "preference", source: "user" });
    expect(reborn.id).not.toBe(removed.id);
    expect(reborn.status).toBe("active");
    expect((await store.list("u1")).map((e) => e.id).sort()).toEqual([kept.id, reborn.id].sort());
  });

  it("search kinds 过滤仅召回指定类型", async () => {
    const store = new MemoryMemoryStore();
    const pref = await store.add("u1", "用户偏好深色主题", ["主题"], { kind: "preference", source: "user" });
    const proj = await store.add("u1", "项目使用 PostgreSQL 17", ["技术栈"], { kind: "project", source: "agent" });
    expect((await store.search("u1", "主题")).map((e) => e.id)).toEqual([pref.id]);
    expect(await store.search("u1", "主题", 5, { kinds: ["project"] })).toEqual([]);
    expect((await store.search("u1", "PostgreSQL", 5, { kinds: ["project"] })).map((e) => e.id)).toEqual([proj.id]);
  });
});

describe("buildMemorySection 注入", () => {
  it("无命中返回空串（不回退最近记忆）", async () => {
    const store = new MemoryMemoryStore();
    await store.add("u1", "用户在杭州工作", ["工作"], { kind: "project", source: "user" });
    expect(await buildMemorySection(store, undefined, "杭州")).toBe("");
    expect(await buildMemorySection(store, "u1", "完全无关的查询词")).toBe("");
    expect(await buildMemorySection(store, "u1", "")).toBe("");
  });

  it("只注入相关命中，不混入无关记忆", async () => {
    const store = new MemoryMemoryStore();
    await store.add("u1", "用户偏好深色主题", ["主题"], { kind: "preference", source: "user" });
    await store.add("u1", "用户在杭州工作", ["工作"], { kind: "project", source: "user" });
    const themeSection = await buildMemorySection(store, "u1", "主题偏好");
    expect(themeSection).toContain("深色主题");
    expect(themeSection).not.toContain("杭州");
    const citySection = await buildMemorySection(store, "u1", "杭州");
    expect(citySection).toContain("杭州");
    expect(citySection).not.toContain("深色主题");
  });

  it("类型、来源、日期与信任提示齐全", async () => {
    const store = new MemoryMemoryStore();
    const pref = await store.add("u1", "用户偏好深色主题", ["记忆检索"], { kind: "preference", source: "user" });
    const proj = await store.add("u1", "项目使用 PostgreSQL 17", ["记忆检索"], { kind: "project", source: "agent" });
    const task = await store.add("u1", "周五前提交文献综述", ["记忆检索"], { kind: "task", source: "system" });
    const section = await buildMemorySection(store, "u1", "记忆检索");
    for (const entry of [pref, proj, task]) expect(section).toContain(`#${entry.id.slice(0, 8)}`);
    expect(section).toContain("长期偏好");
    expect(section).toContain("来源：用户明确");
    expect(section).toContain("可信度：高");
    expect(section).toContain("项目事实");
    expect(section).toContain("来源：助手记录");
    expect(section).toContain("临时任务");
    expect(section).toContain("来源：系统记录");
    expect(section).toContain("可信度：中");
    expect(section).toMatch(/记录于 \d{4}-\d{2}-\d{2}/);
    expect(section).toContain("用户当前消息");
    expect(section).toContain("以当前说法为准");
  });

  it("去重、过滤非生效条目并限制条数", async () => {
    const entries: MemoryEntry[] = [
      makeEntry("aaaaaaaa-1111-4111-8111-111111111111", "用户偏好深色主题"),
      makeEntry("bbbbbbbb-2222-4222-8222-222222222222", "用户偏好 深色主题！"),
      makeEntry("cccccccc-3333-4333-8333-333333333333", "用户偏好浅色主题", { status: "superseded" }),
      ...Array.from({ length: 8 }, (_, i) =>
        makeEntry(
          `dddddddd-${String(i).padStart(4, "0")}-4000-8000-${String(i).padStart(12, "0")}`,
          `项目事实条目 ${i}`,
        ),
      ),
    ];
    const fakeStore: MemoryRepository = {
      async add() {
        throw new Error("not used");
      },
      async search() {
        return entries;
      },
      async list() {
        return entries;
      },
      async update() {
        return undefined;
      },
      async delete() {
        return false;
      },
    };
    const section = await buildMemorySection(fakeStore, "u1", "主题");
    expect(section).not.toContain("浅色主题");
    expect(section.match(/深色主题/g)).toHaveLength(1);
    const lines = section.split("\n").filter((line) => line.startsWith("- [#"));
    expect(lines).toHaveLength(5);
  });
});

describe("memory tools", () => {
  it("所有记忆工具都要求 uid", async () => {
    const store = new MemoryMemoryStore();
    const noUid = makeCtx(undefined);
    expect(text(await createSaveMemoryTool(store).execute({ content: "测试记忆" }, noUid))).toContain("没有用户身份");
    expect(text(await createListMemoriesTool(store).execute({}, noUid))).toContain("没有用户身份");
    expect(text(await createUpdateMemoryTool(store).execute({ id: "any", content: "测试内容" }, noUid))).toContain(
      "没有用户身份",
    );
    expect(text(await createDeleteMemoryTool(store).execute({ id: "any" }, noUid))).toContain("没有用户身份");
  });

  it("save_memory 保存类型/来源，重复保存原位更新", async () => {
    const store = new MemoryMemoryStore();
    const save = createSaveMemoryTool(store);
    const ctx = makeCtx("u1");
    const firstOut = text(
      await save.execute({ content: "用户偏好深色主题", tags: ["主题"], kind: "preference", source: "user" }, ctx),
    );
    expect(firstOut).toContain("已保存记忆");
    const first = (await store.list("u1"))[0];
    expect(first.kind).toBe("preference");
    expect(first.source).toBe("user");
    await new Promise((r) => setTimeout(r, 5));
    const secondOut = text(
      await save.execute({ content: " 用户偏好深色主题 ", tags: ["主题"], kind: "preference", source: "user" }, ctx),
    );
    expect(secondOut).toContain(first.id.slice(0, 8));
    const listed = await store.list("u1");
    expect(listed).toHaveLength(1);
    expect(listed[0].id).toBe(first.id);
    expect(listed[0].updatedAt).toBeGreaterThan(first.updatedAt);
  });

  it("save_memory 冲突保存替代旧偏好", async () => {
    const store = new MemoryMemoryStore();
    const save = createSaveMemoryTool(store);
    const ctx = makeCtx("u1");
    await save.execute({ content: "用户偏好深色主题", tags: ["主题"], kind: "preference", source: "user" }, ctx);
    const out = text(
      await save.execute({ content: "用户偏好浅色主题", tags: ["主题"], kind: "preference", source: "user" }, ctx),
    );
    expect(out).toContain("已替代 1 条旧记忆");
    const active = await store.list("u1");
    expect(active).toHaveLength(1);
    expect(active[0].content).toBe("用户偏好浅色主题");
    const section = await buildMemorySection(store, "u1", "主题偏好");
    expect(section).toContain("浅色主题");
    expect(section).not.toContain("深色主题");
  });

  it("list_memories 展示元数据并支持过滤/limit/include_inactive", async () => {
    const store = new MemoryMemoryStore();
    const ctx = makeCtx("u1");
    const dark = await store.add("u1", "用户偏好深色主题", ["主题"], { kind: "preference", source: "user" });
    const project = await store.add("u1", "项目使用 PostgreSQL 17", ["技术栈"], { kind: "project", source: "agent" });
    const light = await store.add("u1", "用户偏好浅色主题", ["主题"], { kind: "preference", source: "user" });
    const list = createListMemoriesTool(store);
    const all = text(await list.execute({}, ctx));
    expect(all).toContain(project.id);
    expect(all).toContain(light.id);
    expect(all).not.toContain(dark.id);
    expect(all).toContain("长期偏好");
    expect(all).toContain("来源：用户明确");
    expect(all).toContain("状态：生效");
    expect(all).toContain("来源：助手记录");
    expect(all).toContain("项目事实");
    const prefs = text(await list.execute({ kind: "preference" }, ctx));
    expect(prefs).toContain(light.id);
    expect(prefs).not.toContain(project.id);
    const limited = text(await list.execute({ limit: 1 }, ctx));
    expect(limited.split("\n")).toHaveLength(1);
    const withInactive = text(await list.execute({ include_inactive: true }, ctx));
    expect(withInactive).toContain(dark.id);
    expect(withInactive).toContain("已被替代");
  });

  it("update_memory 更正内容、支持短 id 且按 uid 隔离", async () => {
    const store = new MemoryMemoryStore();
    const ctx = makeCtx("u1");
    const dark = await store.add("u1", "用户偏好深色主题", ["主题"], { kind: "preference", source: "user" });
    await store.add("u1", "用户在杭州工作", ["工作"], { kind: "project", source: "user" });
    const update = createUpdateMemoryTool(store);
    const out = text(await update.execute({ id: `#${dark.id.slice(0, 8)}`, content: "用户偏好浅色主题" }, ctx));
    expect(out).toContain("已更新记忆");
    expect(out).toContain("浅色主题");
    expect((await store.get("u1", dark.id))?.content).toBe("用户偏好浅色主题");
    const other = text(await update.execute({ id: dark.id, content: "被篡改" }, makeCtx("u2")));
    expect(other).toContain("未找到记忆");
    expect((await store.get("u1", dark.id))?.content).toBe("用户偏好浅色主题");
    const empty = text(await update.execute({ id: dark.id }, ctx));
    expect(empty).toContain("没有提供需要修改的字段");
  });

  it("update_memory 拒绝已失效条目", async () => {
    const store = new MemoryMemoryStore();
    const ctx = makeCtx("u1");
    const dark = await store.add("u1", "用户偏好深色主题", ["主题"], { kind: "preference", source: "user" });
    const light = await store.add("u1", "用户偏好浅色主题", ["主题"], { kind: "preference", source: "user" });
    const update = createUpdateMemoryTool(store);
    const out = text(await update.execute({ id: dark.id, content: "用户偏好蓝色主题" }, ctx));
    expect(out).toContain("已被替代");
    expect((await store.get("u1", dark.id))?.status).toBe("superseded");
    expect((await store.get("u1", light.id))?.content).toBe("用户偏好浅色主题");
  });

  it("update_memory 可触发冲突替代（工具层闭环）", async () => {
    const store = new MemoryMemoryStore();
    const ctx = makeCtx("u1");
    const a = await store.add("u1", "用户偏好深色主题", ["主题"], { kind: "preference", source: "user" });
    const b = await store.add("u1", "用户喜欢浅色界面", ["界面"], { kind: "preference", source: "user" });
    const update = createUpdateMemoryTool(store);
    const out = text(await update.execute({ id: b.id, content: "用户偏好浅色主题", tags: ["主题"] }, ctx));
    expect(out).toContain("已替代 1 条旧记忆");
    expect((await store.get("u1", a.id))?.status).toBe("superseded");
    const section = await buildMemorySection(store, "u1", "主题偏好");
    expect(section).toContain("浅色主题");
    expect(section).not.toContain("深色主题");
    expect((await store.list("u1")).map((e) => e.id)).toEqual([b.id]);
  });

  it("delete_memory 删除后不再召回，重复删除与跨 uid 提示失败", async () => {
    const store = new MemoryMemoryStore();
    const ctx = makeCtx("u1");
    const entry = await store.add("u1", "用户偏好深色主题", ["主题"], { kind: "preference", source: "user" });
    const del = createDeleteMemoryTool(store);
    const out = text(await del.execute({ id: entry.id.slice(0, 8), reason: "用户要求遗忘" }, ctx));
    expect(out).toContain("已删除记忆");
    expect(await store.search("u1", "主题")).toEqual([]);
    expect(await buildMemorySection(store, "u1", "主题偏好")).toBe("");
    const again = text(await del.execute({ id: entry.id }, ctx));
    expect(again).toContain("已被删除");
    const stranger = text(await del.execute({ id: entry.id }, makeCtx("u2")));
    expect(stranger).toContain("未找到记忆");
    const missing = text(await del.execute({ id: "ffffffff" }, ctx));
    expect(missing).toContain("未找到记忆");
  });
});
