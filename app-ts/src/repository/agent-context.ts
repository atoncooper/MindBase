/**
 * Per-agent persistent context (within a session): one independent context per (sessionId, agentName).
 * Entries are DISTILLED exchanges (task → final answer); tool-call noise never lands here
 * (write-side pollution control). The agent's run state may be done — its context persists.
 */
export interface AgentContextEntry {
  role: "user" | "assistant";
  content: string;
  createdAt: number;
  /** Monotonic per-bucket sequence assigned on append (absent on legacy rows). */
  seq?: number;
}

export interface AgentContextSummary {
  summary: string;
  /** cumulative number of entries folded into rolling summaries (display/legacy; never an array offset) */
  summarizedCount: number;
  /** cursor: sequence number of the last entry covered by this summary; entries with seq <= cursor are folded */
  summarizedSeq?: number;
  /** message-history version the summary was generated from */
  historyVersion?: number;
  sessionId?: string;
  agentName?: string;
  updatedAt: number;
}

export interface AgentSummaryCheckpoint extends AgentContextSummary {
  id: string;
  parentId?: string;
}

export interface AgentContextAppendOptions {
  /** message-history version the appended entry belongs to */
  historyVersion?: number;
}

export interface AgentContextCompressionInput {
  summary: AgentContextSummary;
  /** cursor observed before generating the summary (optimistic concurrency) */
  expectedCursor?: number;
  /** history version observed before generating the summary */
  expectedHistoryVersion?: number;
}

export interface AgentContextRepository {
  append(
    sessionId: string,
    agentName: string,
    entry: AgentContextEntry,
    options?: AgentContextAppendOptions,
  ): Promise<AgentContextEntry>;
  recent(sessionId: string, agentName: string, limit: number): Promise<AgentContextEntry[]>;
  countEntries(sessionId: string, agentName: string): Promise<number>;
  listEntries(sessionId: string, agentName: string, skip: number, limit: number): Promise<AgentContextEntry[]>;
  getSummary(sessionId: string, agentName: string): Promise<AgentContextSummary | undefined>;
  /** Checkpoints belonging to the currently active agent/session branch. */
  listSummaryCheckpoints(sessionId: string, agentName: string, limit: number, beforeId?: string): Promise<AgentSummaryCheckpoint[]>;
  saveSummary(sessionId: string, agentName: string, summary: AgentContextSummary): Promise<void>;
  /**
   * Atomically persist a rolling summary and prune only the entries covered by
   * its cursor (seq <= summarizedSeq). Returns false without writing when the
   * bucket vanished, the cursor moved (another compression won), or the
   * history version changed; concurrent appends with a higher seq are kept.
   */
  commitCompression(
    sessionId: string,
    agentName: string,
    input: AgentContextCompressionInput,
  ): Promise<boolean>;
  /** keep only the last `keepLast` entries (compression prunes what it summarized) */
  trim(sessionId: string, agentName: string, keepLast: number): Promise<void>;
  /** drop context entries for a session (agentName omitted = all agents); returns deleted doc count */
  clear(sessionId: string, agentName?: string): Promise<number>;
}
