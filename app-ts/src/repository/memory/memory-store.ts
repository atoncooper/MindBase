import { randomUUID } from "node:crypto";
import {
  DEFAULT_MEMORY_KIND,
  DEFAULT_MEMORY_SOURCE,
  findMemoryDuplicate,
  mergeMemoryIds,
  normalizeMemoryTags,
  planMemoryConflicts,
  resolveMemoryKind,
  resolveMemorySource,
  scoreMemoryText,
  type MemoryAddOptions,
  type MemoryEntry,
  type MemoryListOptions,
  type MemoryRepository,
  type MemorySearchOptions,
  type MemoryUpdatePatch,
} from "../memory-store.js";

function cloneEntry(entry: MemoryEntry): MemoryEntry {
  return {
    ...entry,
    tags: [...entry.tags],
    ...(entry.supersedes ? { supersedes: [...entry.supersedes] } : {}),
  };
}

/** In-memory implementation: isolated per uid, retrieval scored by keyword tokenization (process-local — cleared on restart). */
export class MemoryMemoryStore implements MemoryRepository {
  private readonly entries: MemoryEntry[] = [];

  private activeFor(uid: string): MemoryEntry[] {
    return this.entries.filter((entry) => entry.uid === uid && entry.status === "active");
  }

  /** Marks the given active entries superseded by supersededBy; history chain stays intact. */
  private supersede(ids: readonly string[], supersededBy: string, at: number): void {
    for (const id of ids) {
      const entry = this.entries.find((candidate) => candidate.id === id);
      if (entry && entry.status === "active") {
        entry.status = "superseded";
        entry.supersededBy = supersededBy;
        entry.updatedAt = at;
      }
    }
  }

  async add(uid: string, content: string, tags: string[] = [], options: MemoryAddOptions = {}): Promise<MemoryEntry> {
    const now = Date.now();
    const trimmed = content.trim();
    const incomingTags = normalizeMemoryTags(tags);
    const active = this.activeFor(uid);
    const duplicate = findMemoryDuplicate(active, trimmed);

    if (duplicate) {
      // Same normalized content: update the existing entry in place instead of adding a second active row.
      const kind = options.kind !== undefined ? resolveMemoryKind(options.kind) : duplicate.kind;
      const source = options.source !== undefined ? resolveMemorySource(options.source) : duplicate.source;
      const effectiveTags = incomingTags.length > 0 ? incomingTags : duplicate.tags;
      const conflictIds = planMemoryConflicts(
        active.filter((entry) => entry.id !== duplicate.id),
        { content: trimmed, tags: effectiveTags, kind },
        { includeDuplicates: true },
      );
      duplicate.content = trimmed;
      duplicate.tags = effectiveTags;
      duplicate.kind = kind;
      duplicate.source = source;
      duplicate.updatedAt = now;
      if (conflictIds.length > 0) {
        this.supersede(conflictIds, duplicate.id, now);
        duplicate.supersedes = mergeMemoryIds(duplicate.supersedes, conflictIds);
      }
      return cloneEntry(duplicate);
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
    this.entries.push(entry);
    if (conflictIds.length > 0) {
      this.supersede(conflictIds, id, now);
    }
    return cloneEntry(entry);
  }

  async search(uid: string, query: string, limit = 5, options: MemorySearchOptions = {}): Promise<MemoryEntry[]> {
    const kinds = options.kinds && options.kinds.length > 0 ? new Set(options.kinds) : undefined;
    const scored = this.entries
      .filter((entry) => entry.uid === uid && entry.status === "active" && (!kinds || kinds.has(entry.kind)))
      .map((entry) => ({ entry, score: scoreMemoryText(entry.content + " " + entry.tags.join(" "), query) }))
      .filter((item) => item.score > 0);
    // Highest relevance first; equal scores keep oldest-first so memory and Mongo ordering match.
    scored.sort((a, b) => b.score - a.score || a.entry.createdAt - b.entry.createdAt);
    return scored.slice(0, limit).map((item) => cloneEntry(item.entry));
  }

  async list(uid: string, limit = 20, options: MemoryListOptions = {}): Promise<MemoryEntry[]> {
    if (limit <= 0) return [];
    const includeInactive = options.includeInactive === true;
    return this.entries
      .filter((entry) => entry.uid === uid && (includeInactive || entry.status === "active"))
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, limit)
      .map(cloneEntry);
  }

  async update(uid: string, id: string, patch: MemoryUpdatePatch): Promise<MemoryEntry | undefined> {
    const target = this.entries.find((entry) => entry.uid === uid && entry.id === id);
    if (!target || target.status !== "active") return undefined;
    const now = Date.now();
    const content = patch.content !== undefined ? patch.content.trim() : target.content;
    if (!content) return undefined;
    const tags = patch.tags !== undefined ? normalizeMemoryTags(patch.tags) : target.tags;
    const kind = patch.kind !== undefined ? resolveMemoryKind(patch.kind) : target.kind;
    const source = patch.source !== undefined ? resolveMemorySource(patch.source) : target.source;
    const conflictIds = planMemoryConflicts(
      this.activeFor(uid).filter((entry) => entry.id !== target.id),
      { content, tags, kind },
      { includeDuplicates: true },
    );
    target.content = content;
    target.tags = tags;
    target.kind = kind;
    target.source = source;
    target.updatedAt = now;
    if (conflictIds.length > 0) {
      this.supersede(conflictIds, target.id, now);
      target.supersedes = mergeMemoryIds(target.supersedes, conflictIds);
    }
    return cloneEntry(target);
  }

  async delete(uid: string, id: string): Promise<boolean> {
    const target = this.entries.find((entry) => entry.uid === uid && entry.id === id);
    if (!target || target.status === "deleted") return false;
    target.status = "deleted";
    target.updatedAt = Date.now();
    return true;
  }

  async get(uid: string, id: string): Promise<MemoryEntry | undefined> {
    const entry = this.entries.find((candidate) => candidate.uid === uid && candidate.id === id);
    return entry ? cloneEntry(entry) : undefined;
  }
}
