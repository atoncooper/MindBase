import { describe, it, beforeAll, afterAll, expect } from "vitest";
import { randomUUID } from "node:crypto";
import type { MongoMemoryStore } from "../../src/repository/mongo/memory-store.js";
import type { MongoConnection } from "../../src/infra/mongo.js";

/**
 * Mongo long-term-memory store closed-loop test: runs real assertions when a local
 * MongoDB is listening (docker compose), otherwise the whole group is skipped.
 * Uses the dedicated test database mind_base_ts_test; does not pollute mind_base_ts.
 * Every case gets a fresh uid so runs never see each other's rows.
 */

process.env.MONGO__URI ||= "mongodb://127.0.0.1:27017";
process.env.MONGO__DB ||= "mind_base_ts_test";

let store: MongoMemoryStore | null = null;
let conn: MongoConnection | null = null;

function newUid(): string {
  return `u-${randomUUID()}`;
}

beforeAll(async () => {
  const { connectMongo } = await import("../../src/infra/mongo.js");
  const { MongoMemoryStore: Cls } = await import("../../src/repository/mongo/memory-store.js");
  conn = await connectMongo();
  store = conn ? await Cls.connect(conn) : null;
}, 15_000);

afterAll(async () => {
  await conn?.close();
});

describe("MongoMemoryStore", () => {
  it("连接（不可用则 skip 整组前提）", (ctx) => {
    if (!store) return ctx.skip();
    expect(store).toBeInstanceOf(Object);
  });

  it("add 落库后可被 list 读回（按 createdAt 倒序）", async (ctx) => {
    if (!store) return ctx.skip();
    const uid = newUid();
    const first = await store.add(uid, "  用户偏好深色主题  ", ["偏好"]);
    expect(first.uid).toBe(uid);
    expect(first.content).toBe("用户偏好深色主题"); // trimmed like the memory implementation
    expect(first.tags).toEqual(["偏好"]);
    await new Promise((r) => setTimeout(r, 5));
    const second = await store.add(uid, "用户在杭州工作");
    const listed = await store.list(uid);
    expect(listed.map((e) => e.content)).toEqual(["用户在杭州工作", "用户偏好深色主题"]);
    expect(listed[0].createdAt).toBeGreaterThanOrEqual(listed[1].createdAt);
    expect(listed[0].id).toBe(second.id);
  });

  it("list 返回该 uid 全部条目、显式 limit 生效", async (ctx) => {
    if (!store) return ctx.skip();
    const uid = newUid();
    for (let i = 0; i < 5; i += 1) await store.add(uid, `记忆 ${i}`);
    expect(await store.list(uid)).toHaveLength(5);
    expect(await store.list(uid, 2)).toHaveLength(2);
  });

  it("search 关键词打分排序（完整命中 > 2-gram 命中）", async (ctx) => {
    if (!store) return ctx.skip();
    const uid = newUid();
    await store.add(uid, "用户说主题很重要");
    await new Promise((r) => setTimeout(r, 5));
    await store.add(uid, "偏好深色主题");
    const hits = await store.search(uid, "深色主题");
    expect(hits).toHaveLength(2);
    expect(hits[0].content).toBe("偏好深色主题"); // full-query hit scores above the 2-gram-only row
    expect(hits[1].content).toBe("用户说主题很重要");
  });

  it("search 默认 limit 5、按 uid 隔离且不命中时为空", async (ctx) => {
    if (!store) return ctx.skip();
    const uid = newUid();
    const other = newUid();
    for (let i = 0; i < 8; i += 1) await store.add(uid, `喜欢咖啡的第 ${i} 条`);
    await store.add(other, "喜欢咖啡");
    const hits = await store.search(uid, "咖啡");
    expect(hits).toHaveLength(5);
    expect(hits.every((e) => e.uid === uid)).toBe(true);
    expect(await store.search(newUid(), "咖啡")).toEqual([]);
  });

  it("tags 参与检索", async (ctx) => {
    if (!store) return ctx.skip();
    const uid = newUid();
    await store.add(uid, "一条没有关键词的记忆", ["旅行"]);
    const hits = await store.search(uid, "旅行");
    expect(hits).toHaveLength(1);
  });

  it("add 补全元数据默认值并支持显式 kind/source", async (ctx) => {
    if (!store) return ctx.skip();
    const uid = newUid();
    const first = await store.add(uid, "用户偏好深色主题");
    expect(first.kind).toBe("project");
    expect(first.source).toBe("agent");
    expect(first.status).toBe("active");
    expect(first.updatedAt).toBe(first.createdAt);
    expect(first.supersedes).toBeUndefined();
    const second = await store.add(uid, "用户在杭州工作", ["工作"], { kind: "preference", source: "user" });
    expect(second.kind).toBe("preference");
    expect(second.source).toBe("user");
    expect(second.status).toBe("active");
  });

  it("重复内容原位更新，不产生第二条", async (ctx) => {
    if (!store) return ctx.skip();
    const uid = newUid();
    const first = await store.add(uid, "用户偏好深色主题", ["主题"], { kind: "preference", source: "user" });
    await new Promise((r) => setTimeout(r, 5));
    const again = await store.add(uid, "  用户偏好 深色主题！ ", ["主题"], { kind: "preference", source: "user" });
    expect(again.id).toBe(first.id);
    expect(again.content).toBe("用户偏好 深色主题！");
    expect(again.updatedAt).toBeGreaterThan(first.updatedAt);
    expect(again.createdAt).toBe(first.createdAt);
    const listed = await store.list(uid);
    expect(listed).toHaveLength(1);
    expect(listed[0].id).toBe(first.id);
  });

  it("冲突偏好替代旧条目（深色→浅色，同标签同类型），无关记忆保持生效", async (ctx) => {
    if (!store) return ctx.skip();
    const uid = newUid();
    const dark = await store.add(uid, "用户偏好深色主题", ["主题"], { kind: "preference", source: "user" });
    const unrelated = await store.add(uid, "用户在杭州工作", ["工作"], { kind: "project", source: "user" });
    await new Promise((r) => setTimeout(r, 5));
    const light = await store.add(uid, "用户偏好浅色主题", ["主题"], { kind: "preference", source: "user" });
    expect(light.supersedes).toEqual([dark.id]);
    const darkAfter = await store.get(uid, dark.id);
    expect(darkAfter?.status).toBe("superseded");
    expect(darkAfter?.supersededBy).toBe(light.id);
    expect((await store.list(uid)).map((e) => e.id).sort()).toEqual([light.id, unrelated.id].sort());
    const all = await store.list(uid, 20, { includeInactive: true });
    expect(all.find((e) => e.id === dark.id)?.status).toBe("superseded");
    expect((await store.search(uid, "主题")).map((e) => e.id)).toEqual([light.id]);
  });

  it("同类型同标签、措辞不同也替代旧条目；数字不同的枚举条目保持独立", async (ctx) => {
    if (!store) return ctx.skip();
    const uid = newUid();
    const old = await store.add(uid, "用户偏好深色主题", ["界面主题"], { kind: "preference", source: "user" });
    const replacement = await store.add(uid, "以后界面都用浅色", ["界面主题"], { kind: "preference", source: "user" });
    expect(replacement.supersedes).toEqual([old.id]);
    expect((await store.list(uid)).map((e) => e.id)).toEqual([replacement.id]);

    const enumUid = newUid();
    for (let i = 0; i < 3; i += 1) await store.add(enumUid, `喜欢咖啡的第 ${i} 条`, [], { kind: "project" });
    expect(await store.list(enumUid)).toHaveLength(3);
    expect(await store.search(enumUid, "咖啡")).toHaveLength(3);
  });

  it("search kinds 过滤仅返回指定类型", async (ctx) => {
    if (!store) return ctx.skip();
    const uid = newUid();
    const pref = await store.add(uid, "用户偏好深色主题", ["主题"], { kind: "preference", source: "user" });
    const project = await store.add(uid, "项目使用 PostgreSQL 17", ["技术栈"], { kind: "project", source: "agent" });
    expect((await store.search(uid, "主题")).map((e) => e.id)).toEqual([pref.id]);
    expect(await store.search(uid, "主题", 5, { kinds: ["project"] })).toEqual([]);
    expect((await store.search(uid, "PostgreSQL", 5, { kinds: ["project"] })).map((e) => e.id)).toEqual([project.id]);
  });

  it("update 修改内容/标签/类型并刷新 updatedAt，按 uid 隔离", async (ctx) => {
    if (!store) return ctx.skip();
    const uid = newUid();
    const otherUid = newUid();
    const dark = await store.add(uid, "用户偏好深色主题", ["主题"], { kind: "preference", source: "user" });
    await new Promise((r) => setTimeout(r, 5));
    const updated = await store.update(uid, dark.id, {
      content: "用户偏好浅色主题",
      tags: ["主题", "界面"],
      kind: "preference",
    });
    expect(updated?.id).toBe(dark.id);
    expect(updated?.content).toBe("用户偏好浅色主题");
    expect(updated?.tags).toEqual(["主题", "界面"]);
    expect(updated?.updatedAt).toBeGreaterThan(dark.updatedAt);
    expect(await store.update(otherUid, dark.id, { content: "篡改" })).toBeUndefined();
    expect(await store.delete(otherUid, dark.id)).toBe(false);
    expect(await store.get(otherUid, dark.id)).toBeUndefined();
    expect((await store.get(uid, dark.id))?.content).toBe("用户偏好浅色主题");
  });

  it("update 触发冲突时替代其他生效条目", async (ctx) => {
    if (!store) return ctx.skip();
    const uid = newUid();
    const a = await store.add(uid, "用户偏好深色主题", ["主题"], { kind: "preference", source: "user" });
    const b = await store.add(uid, "用户喜欢浅色界面", ["界面"], { kind: "preference", source: "user" });
    expect(await store.list(uid)).toHaveLength(2);
    await new Promise((r) => setTimeout(r, 5));
    const changed = await store.update(uid, b.id, { content: "用户偏好浅色主题", tags: ["主题"] });
    expect(changed?.supersedes).toEqual([a.id]);
    const aAfter = await store.get(uid, a.id);
    expect(aAfter?.status).toBe("superseded");
    expect(aAfter?.supersededBy).toBe(b.id);
    expect((await store.list(uid)).map((e) => e.id)).toEqual([b.id]);
    expect((await store.search(uid, "主题")).map((e) => e.id)).toEqual([b.id]);
  });

  it("delete 软删除后不再召回，重复删除返回 false", async (ctx) => {
    if (!store) return ctx.skip();
    const uid = newUid();
    const otherUid = newUid();
    const kept = await store.add(uid, "用户在杭州工作", ["工作"], { kind: "project", source: "user" });
    const removed = await store.add(uid, "用户偏好深色主题", ["主题"], { kind: "preference", source: "user" });
    expect(await store.delete(otherUid, removed.id)).toBe(false);
    expect(await store.delete(uid, removed.id)).toBe(true);
    expect(await store.delete(uid, removed.id)).toBe(false);
    expect((await store.get(uid, removed.id))?.status).toBe("deleted");
    expect(await store.search(uid, "主题")).toEqual([]);
    expect((await store.list(uid)).map((e) => e.id)).toEqual([kept.id]);
    const all = await store.list(uid, 20, { includeInactive: true });
    expect(all.find((e) => e.id === removed.id)?.status).toBe("deleted");
    expect(await store.update(uid, removed.id, { content: "恢复" })).toBeUndefined();
    const reborn = await store.add(uid, "用户偏好深色主题", ["主题"], { kind: "preference", source: "user" });
    expect(reborn.id).not.toBe(removed.id);
    expect((await store.list(uid)).map((e) => e.id).sort()).toEqual([kept.id, reborn.id].sort());
  });

  it("兼容旧版无元数据文档（缺省为生效项目事实）", async (ctx) => {
    if (!store || !conn) return ctx.skip();
    const uid = newUid();
    const legacyId = randomUUID();
    const createdAt = Date.now();
    await conn.db.collection("memory_entries").insertOne({
      _id: legacyId,
      uid,
      content: "用户偏好深色主题",
      tags: ["主题"],
      createdAt,
    });
    const listed = await store.list(uid);
    expect(listed).toHaveLength(1);
    expect(listed[0].kind).toBe("project");
    expect(listed[0].source).toBe("agent");
    expect(listed[0].status).toBe("active");
    expect(listed[0].updatedAt).toBe(createdAt);
    expect(await store.search(uid, "主题")).toHaveLength(1);
    const updated = await store.update(uid, legacyId, {
      content: "用户偏好浅色主题",
      kind: "preference",
      source: "user",
    });
    expect(updated?.kind).toBe("preference");
    expect(updated?.source).toBe("user");
    expect(updated?.tags).toEqual(["主题"]);
    const replacement = await store.add(uid, "用户偏好深色主题", ["主题"], { kind: "preference", source: "user" });
    expect(replacement.supersedes).toEqual([legacyId]);
    const legacyAfter = await store.get(uid, legacyId);
    expect(legacyAfter?.status).toBe("superseded");
    expect(legacyAfter?.supersededBy).toBe(replacement.id);
    expect((await store.list(uid)).map((e) => e.id)).toEqual([replacement.id]);
  });
});
