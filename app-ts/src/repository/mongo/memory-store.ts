import { type Collection, type Filter } from "mongodb";
import { randomUUID } from "node:crypto";
import { createLogger } from "../../logger.js";
import type { MongoConnection } from "../../infra/mongo.js";
import {
  DEFAULT_MEMORY_KIND,
  DEFAULT_MEMORY_SOURCE,
  findMemoryDuplicate,
  mergeMemoryIds,
  normalizeMemoryTags,
  planMemoryConflicts,
  resolveMemoryKind,
  resolveMemorySource,
  resolveMemoryStatus,
  scoreMemoryText,
  type MemoryAddOptions,
  type MemoryEntry,
  type MemoryListOptions,
  type MemoryRepository,
  type MemorySearchOptions,
  type MemoryUpdatePatch,
} from "../memory-store.js";

const log = createLogger("MONGO");

/** Own database (mind_base_ts) — same collection name as the retired Python memory store. */
const COLLECTION = "memory_entries";

/**
 * Retrieval scans the uid's most recent N entries and scores them in the
 * application layer with the shared scorer (scoreMemoryText) instead of a Mongo
 * text index: relevance semantics stay identical to MemoryMemoryStore, and CJK
 * 2-gram matching works without a language-specific index. The bounded scan keeps
 * one turn's lookup O(scan) rather than O(all memories).
 */
const SEARCH_SCAN_LIMIT = 500;

/**
 * Persisted shape. Lifecycle metadata (kind/source/status/updatedAt/supersedes/
 * supersededBy) is optional so rows written before those fields existed still
 * read as active project facts recorded by the assistant.
 */
interface MemoryDoc {
  _id: string;
  uid: string;
  content: string;
  tags?: string[];
  createdAt: number;
  updatedAt?: number;
  kind?: string;
  source?: string;
  status?: string;
  supersededBy?: string;
  supersedes?: string[];
}

/** Active rows plus legacy rows written before the status field existed. */
function activeMemoryFilter(uid: string): Filter<MemoryDoc> {
  return { uid, $or: [{ status: "active" }, { status: { $exists: false } }] };
}

function toEntry(doc: MemoryDoc): MemoryEntry {
  const createdAt = typeof doc.createdAt === "number" ? doc.createdAt : Date.now();
  return {
    id: doc._id,
    uid: doc.uid,
    content: doc.content,
    tags: Array.isArray(doc.tags) ? doc.tags : [],
    createdAt,
    updatedAt: typeof doc.updatedAt === "number" ? doc.updatedAt : createdAt,
    kind: resolveMemoryKind(doc.kind),
    source: resolveMemorySource(doc.source),
    status: resolveMemoryStatus(doc.status),
    ...(typeof doc.supersededBy === "string" ? { supersededBy: doc.supersededBy } : {}),
    ...(Array.isArray(doc.supersedes) && doc.supersedes.length > 0 ? { supersedes: [...doc.supersedes] } : {}),
  };
}

function toDoc(entry: MemoryEntry): MemoryDoc {
  return {
    _id: entry.id,
    uid: entry.uid,
    content: entry.content,
    tags: entry.tags,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
    kind: entry.kind,
    source: entry.source,
    status: entry.status,
    ...(entry.supersededBy ? { supersededBy: entry.supersededBy } : {}),
    ...(entry.supersedes ? { supersedes: entry.supersedes } : {}),
  };
}

/**
 * MongoDB implementation of long-term memory (durable across restarts).
 * Contract, scoring and conflict semantics are shared with the memory
 * implementation through pure helpers in repository/memory-store.ts; the
 * composition root injects the Mongo connection and falls back to memory when
 * that connection is unavailable.
 */
export class MongoMemoryStore implements MemoryRepository {
  private constructor(private readonly coll: Collection<MemoryDoc>) {}

  /**
   * Binds the injected Mongo connection and creates the memory indexes.
   */
  static async connect(conn: MongoConnection): Promise<MongoMemoryStore> {
    const coll = conn.db.collection<MemoryDoc>(COLLECTION);
    try {
      await coll.createIndex({ uid: 1, createdAt: -1 });
      await coll.createIndex({ uid: 1, status: 1, createdAt: -1 });
    } catch (err) {
      log.warn(`[MONGO] memory store index creation failed (queries stay correct): ${err instanceof Error ? err.message : err}`);
    }
    return new MongoMemoryStore(coll);
  }

  private async activeEntries(uid: string): Promise<MemoryEntry[]> {
    const docs = await this.coll.find(activeMemoryFilter(uid)).toArray();
    return docs.map(toEntry);
  }

  private async supersede(ids: readonly string[], supersededBy: string, at: number): Promise<void> {
    if (ids.length === 0) return;
    await this.coll.updateMany(
      { _id: { $in: [...ids] }, $or: [{ status: "active" }, { status: { $exists: false } }] },
      { $set: { status: "superseded", supersededBy, updatedAt: at } },
    );
  }

  async add(uid: string, content: string, tags: string[] = [], options: MemoryAddOptions = {}): Promise<MemoryEntry> {
    const now = Date.now();
    const trimmed = content.trim();
    const incomingTags = normalizeMemoryTags(tags);
    const active = await this.activeEntries(uid);
    const duplicate = findMemoryDuplicate(active, trimmed);

    if (duplicate) {
      // Same normalized content: update the existing row in place instead of inserting a second active row.
      const kind = options.kind !== undefined ? resolveMemoryKind(options.kind) : duplicate.kind;
      const source = options.source !== undefined ? resolveMemorySource(options.source) : duplicate.source;
      const effectiveTags = incomingTags.length > 0 ? incomingTags : duplicate.tags;
      const conflictIds = planMemoryConflicts(
        active.filter((entry) => entry.id !== duplicate.id),
        { content: trimmed, tags: effectiveTags, kind },
        { includeDuplicates: true },
      );
      const supersedes = mergeMemoryIds(duplicate.supersedes, conflictIds);
      const $set: Partial<MemoryDoc> = {
        content: trimmed,
        tags: effectiveTags,
        kind,
        source,
        updatedAt: now,
      };
      if (supersedes.length > 0) $set.supersedes = supersedes;
      await this.coll.updateOne({ _id: duplicate.id, uid }, { $set });
      await this.supersede(conflictIds, duplicate.id, now);
      return {
        ...duplicate,
        content: trimmed,
        tags: effectiveTags,
        kind,
        source,
        updatedAt: now,
        ...(supersedes.length > 0 ? { supersedes } : {}),
      };
    }

    const id = randomUUID();
    const kind = options.kind !== undefined ? resolveMemoryKind(options.kind) : DEFAULT_MEMORY_KIND;
    const source = options.source !== undefined ? resolveMemorySource(options.source) : DEFAULT_MEMORY_SOURCE;
    const conflictIds = planMemoryConflicts(active, { content: trimmed, tags: incomingTags, kind });
    const entry: MemoryEntry = {
      id,
      uid,
      content: trimmed,
      tags: incomingTags,
      createdAt: now,
      updatedAt: now,
      kind,
      source,
      status: "active",
      ...(conflictIds.length > 0 ? { supersedes: conflictIds } : {}),
    };
    await this.coll.insertOne(toDoc(entry));
    await this.supersede(conflictIds, id, now);
    return entry;
  }

  async search(uid: string, query: string, limit = 5, options: MemorySearchOptions = {}): Promise<MemoryEntry[]> {
    const docs = await this.coll
      .find(activeMemoryFilter(uid), { sort: { createdAt: -1 }, limit: SEARCH_SCAN_LIMIT })
      .toArray();
    const kinds = options.kinds && options.kinds.length > 0 ? new Set(options.kinds) : undefined;
    const scored = docs
      .map(toEntry)
      .filter((entry) => entry.status === "active" && (!kinds || kinds.has(entry.kind)))
      .map((entry) => ({
        entry,
        score: scoreMemoryText(`${entry.content} ${entry.tags.join(" ")}`, query),
      }))
      .filter((item) => item.score > 0);
    // tie-break oldest-first so equal-score ordering matches the memory implementation
    scored.sort((a, b) => b.score - a.score || a.entry.createdAt - b.entry.createdAt);
    return scored.slice(0, limit).map((item) => item.entry);
  }

  async list(uid: string, limit = 20, options: MemoryListOptions = {}): Promise<MemoryEntry[]> {
    if (limit <= 0) return [];
    const filter: Filter<MemoryDoc> = options.includeInactive === true ? { uid } : activeMemoryFilter(uid);
    const docs = await this.coll.find(filter, { sort: { createdAt: -1 }, limit }).toArray();
    return docs.map(toEntry);
  }

  async update(uid: string, id: string, patch: MemoryUpdatePatch): Promise<MemoryEntry | undefined> {
    const doc = await this.coll.findOne({ _id: id, uid });
    if (!doc) return undefined;
    const target = toEntry(doc);
    if (target.status !== "active") return undefined;
    const now = Date.now();
    const content = patch.content !== undefined ? patch.content.trim() : target.content;
    if (!content) return undefined;
    const tags = patch.tags !== undefined ? normalizeMemoryTags(patch.tags) : target.tags;
    const kind = patch.kind !== undefined ? resolveMemoryKind(patch.kind) : target.kind;
    const source = patch.source !== undefined ? resolveMemorySource(patch.source) : target.source;
    const others = (await this.activeEntries(uid)).filter((entry) => entry.id !== target.id);
    const conflictIds = planMemoryConflicts(others, { content, tags, kind }, { includeDuplicates: true });
    const supersedes = mergeMemoryIds(target.supersedes, conflictIds);
    const $set: Partial<MemoryDoc> = { content, tags, kind, source, updatedAt: now };
    if (supersedes.length > 0) $set.supersedes = supersedes;
    await this.coll.updateOne({ _id: id, uid }, { $set });
    await this.supersede(conflictIds, id, now);
    return {
      ...target,
      content,
      tags,
      kind,
      source,
      updatedAt: now,
      ...(supersedes.length > 0 ? { supersedes } : {}),
    };
  }

  async delete(uid: string, id: string): Promise<boolean> {
    const result = await this.coll.updateOne(
      { _id: id, uid, status: { $ne: "deleted" } },
      { $set: { status: "deleted", updatedAt: Date.now() } },
    );
    return result.modifiedCount > 0;
  }

  async get(uid: string, id: string): Promise<MemoryEntry | undefined> {
    const doc = await this.coll.findOne({ _id: id, uid });
    return doc ? toEntry(doc) : undefined;
  }
}
