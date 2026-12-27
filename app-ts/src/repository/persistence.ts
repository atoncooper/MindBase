/**
 * Chat persistence contracts (repository layer): interfaces here, in-memory
 * implementations under memory/ and the MongoDB adapter under mongo/. Minimal
 * data surface required by the Turn lifecycle of Python services/chat/lifecycle.py.
 */
export interface ChatSession {
  id: string;
  uid?: string;
  title?: string;
  createdAt: number;
  updatedAt: number;
  /** bumped whenever a message lands in the session (Python last_message_at) */
  lastMessageAt?: number;
  /**
   * Monotonic version of the message history. Bumped on every turn start and on
   * destructive history mutations (clear / truncate / regenerate / delete); used
   * to reject stale derived state (rolling summary, background compression).
   */
  historyVersion?: number;
  /**
   * 科研项目绑定（新建会话时可选）：会话级持久化，使「在对话中继续 / 回到历史会话」
   * 仍保留科研项目上下文；缺省 = 普通对话。每轮请求仍可用 academic_project_id 覆盖。
   */
  academicProjectId?: string;
}

export type MessageRole = "user" | "assistant";

/** Durable image attachment: an object under the chat-images/ MinIO prefix.
 * Display goes through presigned GET URLs; model-context hydration reads the
 * object back as a data URL (remote providers cannot reach local MinIO). */
export interface StoredChatImage {
  key: string;
  contentType: string;
  sizeBytes: number;
}

export interface ChatMessage {
  id: string;
  sessionId: string;
  role: MessageRole;
  content: string;
  sources?: import("../context/types.js").Source[];
  /** structured UI artifacts produced this turn (plot / diagram / quiz / academic_*).
   * Stream-only payloads are persisted here so a history reload keeps the cards;
   * the client renders known kinds and falls back to a JSON card for unknown ones. */
  artifacts?: import("../context/types.js").Artifact[];
  /** token usage captured from the LLM finish frame */
  usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number };
  /** pending placeholder (while the assistant message is streaming) */
  status: "pending" | "done" | "failed";
  /** assistant generation error text when status = failed */
  error?: string;
  /** multimodal user messages: attached images for display (presigned URLs on
   * MinIO-backed messages; legacy inline data URLs otherwise) */
  images?: string[];
  /** durable image attachments (MinIO chat-images/*); hydrated to `images` by callers */
  imageRefs?: StoredChatImage[];
  createdAt: number;
}

/** Rolling compressed summary of a conversation (context compression, mirrors Python Redis summary). */
export interface ConversationSummary {
  summary: string;
  /** number of done messages already covered by the summary (they are excluded from recompression) */
  summarizedCount: number;
  updatedAt: number;
  /** history version the summary was built against (absent on legacy rows) */
  historyVersion?: number;
}

/** Immutable committed snapshot of a rolling summary, newest linked to oldest. */
export interface ConversationSummaryCheckpoint extends ConversationSummary {
  id: string;
  parentId?: string;
}

/**
 * Thrown when a caller tries to use an existing session owned by a different
 * user (or an owned session without matching identity). HTTP layers map this
 * to 404 so session existence is not leaked.
 */
export class SessionOwnershipError extends Error {
  constructor(readonly sessionId: string) {
    super("会话不存在");
    this.name = "SessionOwnershipError";
  }
}

export interface ChatSessionRepository {
  /**
   * Return the existing session when owned by the caller, create it only when
   * absent, and throw SessionOwnershipError when an existing session belongs to
   * another owner. Anonymous callers (uid undefined) may only reuse anonymous
   * sessions.
   */
  getOrCreate(sessionId: string, uid?: string): Promise<ChatSession>;
  /** undefined when the session does not exist (no implicit create) */
  get(sessionId: string, uid?: string): Promise<ChatSession | undefined>;
  /**
   * Ownership guard for entry points that must validate before any write:
   * returns the existing session when owned, undefined when absent, and throws
   * SessionOwnershipError when the session exists with a different owner.
   */
  assertOwnedOrAbsent(sessionId: string, uid?: string): Promise<ChatSession | undefined>;
  touch(sessionId: string): Promise<void>;
  rename(sessionId: string, title: string): Promise<void>;
  /** Bind/unbind the session's research project (undefined = 普通对话). */
  setAcademicProject(sessionId: string, projectId: string | undefined): Promise<void>;
  list(uid?: string): Promise<ChatSession[]>;
  /** hard-delete the session row (messages are deleted separately) */
  delete(sessionId: string, uid?: string): Promise<boolean>;
  getSummary(sessionId: string): Promise<ConversationSummary | undefined>;
  /** List only checkpoints reachable from the current session history. */
  listSummaryCheckpoints(sessionId: string, limit: number, beforeId?: string): Promise<ConversationSummaryCheckpoint[]>;
  saveSummary(sessionId: string, summary: ConversationSummary): Promise<void>;
  /** Current message-history version (0 when the session does not exist yet). */
  getHistoryVersion(sessionId: string): Promise<number>;
  /** Increment and return the message-history version; no-op when the session is absent. */
  bumpHistoryVersion(sessionId: string): Promise<number>;
  /** Clear summary and checkpoint branch; also invalidate in-flight summary writers. */
  clearSummary(sessionId: string): Promise<void>;
  /**
   * Conditional summary write: saves only when the current history version still
   * equals expectedVersion. Returns false when the history changed while the
   * summary was being generated (stale compression result must be discarded).
   * A successful write also commits an immutable checkpoint. When provided,
   * expectedSummarizedCount prevents concurrent writers from replacing newer work.
   */
  saveSummaryIfVersion(sessionId: string, summary: ConversationSummary, expectedVersion: number, expectedSummarizedCount?: number): Promise<boolean>;
}

export interface MessageRepository {
  beginTurn(
    sessionId: string,
    userMessage: string,
    /** inline data URLs (legacy fallback when image storage is non-durable) */
    images?: string[],
    /** durable MinIO refs — stored INSTEAD of the data URLs when provided */
    imageRefs?: StoredChatImage[],
  ): Promise<{ userMsg: ChatMessage; assistantMsg: ChatMessage }>;
  appendChunk(assistantMsgId: string, delta: string): Promise<void>;
  /** clear streamed content after a `reset` frame (retry restarts from scratch) */
  resetContent(assistantMsgId: string): Promise<void>;
  finalizeTurn(
    assistantMsgId: string,
    patch: {
      sources?: import("../context/types.js").Source[];
      usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number };
      /** structured artifacts emitted by the turn; capped by ChatService before persisting */
      artifacts?: import("../context/types.js").Artifact[];
      status: "done" | "failed";
      /** generation error text when status = failed */
      error?: string;
    },
  ): Promise<void>;
  recentMessages(sessionId: string, limit: number): Promise<ChatMessage[]>;
  /**
   * Done messages strictly before the anchor message, in chronological order
   * (at most the last `limit`). Returns undefined when the anchor does not
   * exist in the session. Used to build a regeneration context from history
   * that excludes the replaced turn and everything after it.
   */
  recentMessagesBefore(sessionId: string, anchorMsgId: string, limit: number): Promise<ChatMessage[] | undefined>;
  getMessage(messageId: string): Promise<ChatMessage | undefined>;
  /** total count of done messages in the session (for compression threshold checks) */
  countDone(sessionId: string): Promise<number>;
  /** done messages in createdAt order with offset pagination (older-than-recent-window slice) */
  listDone(sessionId: string, skip: number, limit: number): Promise<ChatMessage[]>;
  /** ALL messages of the session (any status) in createdAt order — history reads */
  listBySession(sessionId: string): Promise<ChatMessage[]>;
  /** one history page in createdAt order (DB-level skip/limit; no full-session read) */
  listBySessionPage(sessionId: string, skip: number, limit: number): Promise<ChatMessage[]>;
  /** total message count of the session (any status) */
  countBySession(sessionId: string): Promise<number>;
  /** hard-delete every message of the session; returns the deleted count */
  deleteBySession(sessionId: string): Promise<number>;
  /** delete the anchor message and everything after it (regenerate flow);
   * returns undefined when the anchor msg does not exist in the session */
  truncateFrom(sessionId: string, anchorMsgId: string): Promise<number | undefined>;
  /**
   * Delete messages from fromMsgId (inclusive) up to beforeMsgId (exclusive).
   * Regenerate cleanup: drop the replaced turn + any later turns, keep the new
   * turn that was appended at the end.
   */
  deleteRange(sessionId: string, fromMsgId: string, beforeMsgId: string): Promise<number | undefined>;
}
