import { z } from "zod";
import { defineTool } from "../base.js";
import {
  memoryKindLabel,
  memorySourceLabel,
  memoryStatusLabel,
  memoryTrustLabel,
  type MemoryEntry,
  type MemoryRepository,
  type MemoryUpdatePatch,
} from "../../repository/memory-store.js";
import { formatDateIn } from "../../utils/datetime.js";

/** Bounded scan for partial-id lookup and kind filtering (enough for interactive correction). */
const MEMORY_SCAN_LIMIT = 500;

const memoryKindSchema = z.enum(["preference", "project", "task"]);
const memorySourceSchema = z.enum(["user", "agent", "system"]);

type MemoryLookup = { entry: MemoryEntry } | { error: string };

/** Resolves a full id or a unique id prefix (with optional leading '#') within the caller's own memories. */
async function lookupMemory(store: MemoryRepository, uid: string, rawId: string): Promise<MemoryLookup> {
  const id = rawId.trim().replace(/^#/, "");
  if (!id) return { error: "记忆 id 不能为空" };
  const exact = store.get ? await store.get(uid, id) : undefined;
  if (exact) return { entry: exact };
  const listed = await store.list(uid, MEMORY_SCAN_LIMIT, { includeInactive: true });
  const matches = listed.filter((entry) => entry.id.startsWith(id));
  if (matches.length === 1) return { entry: matches[0] };
  if (matches.length > 1) return { error: `前缀 #${id} 匹配到多条记忆，请使用更完整的 id` };
  return { error: `未找到记忆 #${id}` };
}

function formatMemoryListLine(entry: MemoryEntry): string {
  const tags = entry.tags.length > 0 ? `；标签：${entry.tags.join("、")}` : "";
  const supersededBy = entry.supersededBy ? `；替代者：#${entry.supersededBy.slice(0, 8)}` : "";
  return `- #${entry.id} [${memoryKindLabel(entry.kind)}] ${entry.content}（来源：${memorySourceLabel(entry.source)}；可信度：${memoryTrustLabel(entry.source)}；记录于 ${formatDateIn(new Date(entry.updatedAt))}；状态：${memoryStatusLabel(entry.status)}${tags}${supersededBy}）`;
}

function formatWroteResult(prefix: string, entry: MemoryEntry): string {
  const replaced = entry.supersedes && entry.supersedes.length > 0 ? `（已替代 ${entry.supersedes.length} 条旧记忆）` : "";
  return `${prefix} #${entry.id.slice(0, 8)}：${entry.content}${replaced}`;
}

/**
 * save_memory: writes user long-term memory (uid from ToolRunContext; the LLM
 * cannot specify identity). Duplicate content updates the existing entry in
 * place; conflicting active entries are superseded instead of coexisting.
 * Memory recall does not go through tools — the context layer injects it into
 * the prompt each turn (see context/memory.ts).
 */
export function createSaveMemoryTool(store: MemoryRepository) {
  return defineTool({
    name: "save_memory",
    description:
      "保存一条用户长期记忆（长期偏好、项目事实或临时任务）。内容应独立自包含。重复保存同一内容会自动更新原条目；同类型同标签的冲突旧记忆会被标记为已被替代，不会与当前记忆共存。用户明确说出的内容请用 source=user。",
    inputSchema: z.object({
      content: z.string().min(2).max(500).describe("记忆内容，一句话自包含"),
      tags: z.array(z.string()).optional().describe("标签，如 [\"主题\",\"偏好\"]；同一主题应复用同一标签，便于冲突更新"),
      kind: memoryKindSchema.optional().describe("记忆类型：preference=长期偏好，project=项目事实，task=临时任务；默认 project"),
      source: memorySourceSchema.optional().describe("记忆来源：user=用户明确表述，agent=助手从对话归纳，system=系统记录；默认 agent"),
    }),
    async execute(args, ctx) {
      if (ctx.uid === undefined) {
        return "保存失败：当前会话没有用户身份。";
      }
      if (args.content.trim().length < 2) {
        return "保存失败：记忆内容至少需要 2 个字符。";
      }
      const entry = await store.add(ctx.uid, args.content, args.tags ?? [], { kind: args.kind, source: args.source });
      return formatWroteResult("已保存记忆", entry);
    },
  });
}

/** list_memories: view own memories (active by default) so the model can find ids to correct or delete. */
export function createListMemoriesTool(store: MemoryRepository) {
  return defineTool({
    name: "list_memories",
    description:
      "列出用户长期记忆（默认仅生效条目），返回 id、类型、来源、更新时间、状态与内容。用于查看已有记忆、查找需要 update_memory 或 delete_memory 的 id；默认不展示已被替代/已删除的条目。",
    inputSchema: z.object({
      kind: memoryKindSchema.optional().describe("按记忆类型过滤：preference=长期偏好，project=项目事实，task=临时任务"),
      limit: z.number().int().min(1).max(50).optional().describe("返回条数，默认 20"),
      include_inactive: z.boolean().optional().describe("是否包含已被替代/已删除的记忆，默认 false"),
    }),
    async execute(args, ctx) {
      if (ctx.uid === undefined) return "读取失败：当前会话没有用户身份。";
      const includeInactive = args.include_inactive === true;
      const limit = args.limit ?? 20;
      let entries = await store.list(ctx.uid, args.kind ? MEMORY_SCAN_LIMIT : limit, { includeInactive });
      if (args.kind) {
        entries = entries.filter((entry) => entry.kind === args.kind).slice(0, limit);
      }
      if (entries.length === 0) return "暂无长期记忆。";
      return entries.map(formatMemoryListLine).join("\n");
    },
  });
}

/** update_memory: corrects an existing own memory in place; conflicting active entries become superseded. */
export function createUpdateMemoryTool(store: MemoryRepository) {
  return defineTool({
    name: "update_memory",
    description:
      "更正已有长期记忆的内容、标签或类型（按 id）。用户改口、偏好变化或旧记忆不准确时使用；更新会刷新记录时间，并把与新内容冲突的生效旧记忆标记为已被替代。id 可传 list_memories 返回的完整 id 或记忆区段中的短 id。",
    inputSchema: z.object({
      id: z.string().min(1).describe("要更正的记忆 id（来自 list_memories 或上下文记忆区段）"),
      content: z.string().min(2).max(500).optional().describe("新的完整记忆内容；不传则不改"),
      tags: z.array(z.string()).optional().describe("新的标签列表（替换原标签）；不传则不改，传 [] 清空"),
      kind: memoryKindSchema.optional().describe("新的记忆类型；不传则不改"),
    }),
    async execute(args, ctx) {
      if (ctx.uid === undefined) return "更新失败：当前会话没有用户身份。";
      const lookup = await lookupMemory(store, ctx.uid, args.id);
      if ("error" in lookup) return `更新失败：${lookup.error}。`;
      if (lookup.entry.status !== "active") {
        return `更新失败：记忆 #${lookup.entry.id.slice(0, 8)} 当前状态为「${memoryStatusLabel(lookup.entry.status)}」，无法更新；如需恢复请重新保存。`;
      }
      if (args.content !== undefined && args.content.trim().length < 2) {
        return "更新失败：记忆内容至少需要 2 个字符。";
      }
      const patch: MemoryUpdatePatch = {};
      if (args.content !== undefined) patch.content = args.content;
      if (args.tags !== undefined) patch.tags = args.tags;
      if (args.kind !== undefined) patch.kind = args.kind;
      if (Object.keys(patch).length === 0) return "更新失败：没有提供需要修改的字段。";
      const updated = await store.update(ctx.uid, lookup.entry.id, patch);
      if (!updated) return `更新失败：未找到记忆 #${lookup.entry.id.slice(0, 8)}。`;
      return formatWroteResult("已更新记忆", updated);
    },
  });
}

/** delete_memory: soft-deletes one own memory so it is never recalled again. */
export function createDeleteMemoryTool(store: MemoryRepository) {
  return defineTool({
    name: "delete_memory",
    description:
      "删除一条用户长期记忆（软删除，删除后不再被召回）。仅在用户明确要求遗忘/删除某条记忆时调用；若只是偏好或事实更新，用 save_memory 或 update_memory 会自动替代旧条目。按 id 定位，可传完整 id 或短 id。",
    inputSchema: z.object({
      id: z.string().min(1).describe("要删除的记忆 id（来自 list_memories 或上下文记忆区段）"),
      reason: z.string().max(200).optional().describe("删除原因（可选，仅用于确认，不落库）"),
    }),
    async execute(args, ctx) {
      if (ctx.uid === undefined) return "删除失败：当前会话没有用户身份。";
      const lookup = await lookupMemory(store, ctx.uid, args.id);
      if ("error" in lookup) return `删除失败：${lookup.error}。`;
      if (lookup.entry.status === "deleted") {
        return `删除失败：记忆 #${lookup.entry.id.slice(0, 8)} 已被删除。`;
      }
      const ok = await store.delete(ctx.uid, lookup.entry.id);
      if (!ok) return `删除失败：未找到记忆 #${lookup.entry.id.slice(0, 8)}。`;
      return `已删除记忆 #${lookup.entry.id.slice(0, 8)}：${lookup.entry.content}`;
    },
  });
}
