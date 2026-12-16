/** MemoryRepository: user long-term memory storage (implementations: memory/ in-process, mongo/ durable; survives restarts only with Mongo). */
export const MEMORY_KINDS = ["preference", "project", "task"] as const;
/** Long-term preference / project fact / temporary task. */
export type MemoryKind = (typeof MEMORY_KINDS)[number];

export const MEMORY_SOURCES = ["user", "agent", "system"] as const;
/** Where the memory came from: explicit user statement / assistant note / system record. */
export type MemorySource = (typeof MEMORY_SOURCES)[number];

export const MEMORY_STATUSES = ["active", "superseded", "deleted"] as const;
/** Active entries are recallable; superseded and deleted entries never are. */
export type MemoryStatus = (typeof MEMORY_STATUSES)[number];

export const DEFAULT_MEMORY_KIND: MemoryKind = "project";
export const DEFAULT_MEMORY_SOURCE: MemorySource = "agent";
export const DEFAULT_MEMORY_STATUS: MemoryStatus = "active";

export interface MemoryEntry {
  id: string;
  uid: string;
  content: string;
  tags: string[];
  createdAt: number;
  updatedAt: number;
  kind: MemoryKind;
  source: MemorySource;
  status: MemoryStatus;
  /** Id of the active entry that replaced this one (present when status is "superseded"). */
  supersededBy?: string;
  /** Ids of older active entries this entry replaced when it was written or updated. */
  supersedes?: string[];
}

export interface MemoryAddOptions {
  kind?: MemoryKind;
  source?: MemorySource;
}

export interface MemorySearchOptions {
  kinds?: MemoryKind[];
}

export interface MemoryListOptions {
  /** Include superseded/deleted entries (default false: active only). */
  includeInactive?: boolean;
}

export interface MemoryUpdatePatch {
  content?: string;
  tags?: string[];
  kind?: MemoryKind;
  source?: MemorySource;
}

export interface MemoryRepository {
  add(uid: string, content: string, tags?: string[], options?: MemoryAddOptions): Promise<MemoryEntry>;
  /** Only active entries are recallable; options.kinds narrows recall to the given kinds. */
  search(uid: string, query: string, limit?: number, options?: MemorySearchOptions): Promise<MemoryEntry[]>;
  list(uid: string, limit?: number, options?: MemoryListOptions): Promise<MemoryEntry[]>;
  /** Own-uid update; refreshes updatedAt and supersedes conflicting active entries. Returns undefined when the entry is absent or inactive. */
  update(uid: string, id: string, patch: MemoryUpdatePatch): Promise<MemoryEntry | undefined>;
  /** Own-uid soft delete; deleted entries are never recalled again. */
  delete(uid: string, id: string): Promise<boolean>;
  /** Own-uid lookup including inactive entries (lets callers inspect lifecycle state). */
  get?(uid: string, id: string): Promise<MemoryEntry | undefined>;
}

export const MEMORY_KIND_LABELS: Record<MemoryKind, string> = {
  preference: "长期偏好",
  project: "项目事实",
  task: "临时任务",
};

export const MEMORY_SOURCE_LABELS: Record<MemorySource, string> = {
  user: "用户明确",
  agent: "助手记录",
  system: "系统记录",
};

export const MEMORY_STATUS_LABELS: Record<MemoryStatus, string> = {
  active: "生效",
  superseded: "已被替代",
  deleted: "已删除",
};

export function memoryKindLabel(kind: MemoryKind): string {
  return MEMORY_KIND_LABELS[kind] ?? kind;
}

export function memorySourceLabel(source: MemorySource): string {
  return MEMORY_SOURCE_LABELS[source] ?? source;
}

export function memoryStatusLabel(status: MemoryStatus): string {
  return MEMORY_STATUS_LABELS[status] ?? status;
}

/** Trust hint shown next to recalled memories: explicit user statements are high, derived records medium. */
export function memoryTrustLabel(source: MemorySource): string {
  return source === "user" ? "高" : "中";
}

export function isMemoryKind(value: unknown): value is MemoryKind {
  return typeof value === "string" && (MEMORY_KINDS as readonly string[]).includes(value);
}

export function isMemorySource(value: unknown): value is MemorySource {
  return typeof value === "string" && (MEMORY_SOURCES as readonly string[]).includes(value);
}

export function isMemoryStatus(value: unknown): value is MemoryStatus {
  return typeof value === "string" && (MEMORY_STATUSES as readonly string[]).includes(value);
}

/** Defaults for missing/invalid persisted metadata (legacy Mongo rows carry no kind/source/status). */
export function resolveMemoryKind(value: unknown): MemoryKind {
  return isMemoryKind(value) ? value : DEFAULT_MEMORY_KIND;
}

export function resolveMemorySource(value: unknown): MemorySource {
  return isMemorySource(value) ? value : DEFAULT_MEMORY_SOURCE;
}

export function resolveMemoryStatus(value: unknown): MemoryStatus {
  return isMemoryStatus(value) ? value : DEFAULT_MEMORY_STATUS;
}

/**
 * Keyword relevance score shared by every MemoryRepository implementation
 * (memory/immediate + mongo/durable) so recall semantics do not drift when the
 * backing store changes: full-query hit weighs most, then whitespace/explicit
 * tokens, then sliding 2-grams (covers Chinese queries without separators).
 *
 * Lives in the contract (no I/O) because the Mongo adapter scores in the
 * application layer instead of relying on a text index.
 */
export function scoreMemoryText(text: string, query: string): number {
  const lower = text.toLowerCase();
  const q = query.toLowerCase().trim();
  if (!q) return 0;
  let score = 0;
  if (lower.includes(q)) score += 3;
  // Whitespace tokenization (English/explicit tokenization)
  for (const token of q.split(/[\s,，。;；]+/).filter((t) => t.length >= 2)) {
    if (lower.includes(token)) score += 1;
  }
  // Chinese 2-grams: covers Chinese queries without separators (e.g. "主题偏好" matching "偏好深色主题")
  const grams = q.match(/.{2}/gu) ?? [];
  for (const gram of grams) {
    if (lower.includes(gram)) score += 0.5;
  }
  return score;
}

/**
 * Canonical comparison form of memory text: NFKC, lowercase, whitespace and
 * punctuation/symbols removed. Used for exact-duplicate detection and textual
 * overlap scoring; never persisted, so stored content keeps its original form.
 */
export function normalizeMemoryText(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
}

/** Trimmed, non-empty, case-insensitively deduplicated tags preserving caller casing. */
export function normalizeMemoryTags(tags?: readonly string[]): string[] {
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of tags ?? []) {
    const tag = raw.trim();
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    normalized.push(tag);
  }
  return normalized;
}

/** Union of two id lists preserving order; used for the supersedes audit chain. */
export function mergeMemoryIds(base?: readonly string[], added?: readonly string[]): string[] {
  const merged: string[] = [];
  const seen = new Set<string>();
  for (const id of [...(base ?? []), ...(added ?? [])]) {
    if (seen.has(id)) continue;
    seen.add(id);
    merged.push(id);
  }
  return merged;
}

/**
 * Similarity features for one memory text: CJK/character 2-grams over the
 * normalized text plus ASCII alphanumeric words (length >= 2) so English terms
 * participate as units instead of only as character fragments.
 */
export function memoryTextFeatures(content: string): Set<string> {
  const normalized = normalizeMemoryText(content);
  const features = new Set<string>();
  if (normalized.length === 1) features.add("c:" + normalized);
  for (let i = 0; i + 1 < normalized.length; i += 1) {
    features.add("g:" + normalized.slice(i, i + 2));
  }
  for (const word of content.normalize("NFKC").toLowerCase().match(/[a-z0-9]{2,}/g) ?? []) {
    features.add("w:" + word);
  }
  return features;
}

/** Jaccard similarity over memoryTextFeatures, in [0, 1]. */
export function memoryTextSimilarity(a: string, b: string): number {
  const left = memoryTextFeatures(a);
  const right = memoryTextFeatures(b);
  if (left.size === 0 || right.size === 0) return 0;
  let shared = 0;
  for (const feature of left) {
    if (right.has(feature)) shared += 1;
  }
  return shared / (left.size + right.size - shared);
}

/**
 * Text-similarity threshold for treating two different contents as conflicting.
 * Calibrated so a single-value change inside the same statement (for example a
 * dark theme preference changed to a light theme preference) supersedes the
 * old entry, while unrelated statements that only share a common subject prefix
 * stay distinct.
 */
export const MEMORY_STRONG_OVERLAP = 0.55;

/** Numeric values are compared separately: enumerated items ("item 0", "item 1") are distinct memories. */
function memoryNumberSignature(content: string): string {
  const numbers = content.normalize("NFKC").match(/\d+(?:\.\d+)?/g) ?? [];
  return [...numbers].sort().join("|");
}

export type MemoryRelation = "duplicate" | "conflict" | "distinct";

export interface MemoryConflictInput {
  content: string;
  tags?: readonly string[];
  kind: MemoryKind;
}

export interface MemoryConflictEntry extends MemoryConflictInput {
  id: string;
}

function sharesMemoryTag(a?: readonly string[], b?: readonly string[]): boolean {
  const left = new Set(normalizeMemoryTags(a).map((tag) => tag.toLowerCase()));
  if (left.size === 0) return false;
  const right = new Set(normalizeMemoryTags(b).map((tag) => tag.toLowerCase()));
  for (const tag of left) {
    if (right.has(tag)) return true;
  }
  return false;
}

/**
 * Deterministic relation between an active existing memory and a candidate write:
 * - duplicate: same normalized content (caller updates the existing entry in place);
 * - conflict: same kind with a shared tag, or strong textual overlap (caller marks
 *   the existing entry superseded so only the newer version stays active);
 * - distinct: both entries may coexist as active.
 *
 * Text-only conflicts are skipped when the numeric values differ, so enumerated
 * entries such as "the 0th coffee note" and "the 1st coffee note" are not merged.
 */
export function classifyMemoryRelation(existing: MemoryConflictInput, candidate: MemoryConflictInput): MemoryRelation {
  const existingText = normalizeMemoryText(existing.content);
  const candidateText = normalizeMemoryText(candidate.content);
  if (!existingText || !candidateText) return "distinct";
  if (existingText === candidateText) return "duplicate";
  if (existing.kind === candidate.kind && sharesMemoryTag(existing.tags, candidate.tags)) {
    return "conflict";
  }
  if (memoryNumberSignature(existing.content) === memoryNumberSignature(candidate.content)) {
    if (memoryTextSimilarity(existing.content, candidate.content) >= MEMORY_STRONG_OVERLAP) {
      return "conflict";
    }
  }
  return "distinct";
}

export function findMemoryDuplicate<T extends { content: string }>(entries: readonly T[], content: string): T | undefined {
  const target = normalizeMemoryText(content);
  if (!target) return undefined;
  return entries.find((entry) => normalizeMemoryText(entry.content) === target);
}

/**
 * Ids of active entries that must be superseded by the candidate. When
 * includeDuplicates is set (update flow), entries whose content equals the
 * candidate also count so two active entries can never hold the same content.
 */
export function planMemoryConflicts(
  activeEntries: readonly MemoryConflictEntry[],
  candidate: MemoryConflictInput,
  options: { includeDuplicates?: boolean } = {},
): string[] {
  const includeDuplicates = options.includeDuplicates === true;
  const conflicts: string[] = [];
  for (const entry of activeEntries) {
    const relation = classifyMemoryRelation(entry, candidate);
    if (relation === "conflict" || (includeDuplicates && relation === "duplicate")) {
      conflicts.push(entry.id);
    }
  }
  return conflicts;
}
