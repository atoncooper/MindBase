import type {
  AgentContextAppendOptions,
  AgentContextCompressionInput,
  AgentContextEntry,
  AgentContextRepository,
  AgentContextSummary,
} from "../agent-context.js";

interface ContextBucket {
  entries: AgentContextEntry[];
  summary?: AgentContextSummary;
  nextSeq: number;
  historyVersion?: number;
}

/** In-memory implementation: isolation key = `${sessionId}:${agentName}`. */
export class MemoryAgentContextStore implements AgentContextRepository {
  private readonly buckets = new Map<string, ContextBucket>();

  private key(sessionId: string, agentName: string): string {
    return `${sessionId}:${agentName}`;
  }

  private bucket(sessionId: string, agentName: string): ContextBucket {
    const k = this.key(sessionId, agentName);
    let b = this.buckets.get(k);
    if (!b) {
      b = { entries: [], nextSeq: 1 };
      this.buckets.set(k, b);
    }
    return b;
  }

  async append(
    sessionId: string,
    agentName: string,
    entry: AgentContextEntry,
    options?: AgentContextAppendOptions,
  ): Promise<AgentContextEntry> {
    const b = this.bucket(sessionId, agentName);
    if (options?.historyVersion !== undefined) b.historyVersion = options.historyVersion;
    const stored: AgentContextEntry = { ...entry, seq: b.nextSeq };
    b.nextSeq += 1;
    b.entries.push(stored);
    return stored;
  }

  private peek(sessionId: string, agentName: string): ContextBucket | undefined {
    return this.buckets.get(this.key(sessionId, agentName));
  }

  async recent(sessionId: string, agentName: string, limit: number): Promise<AgentContextEntry[]> {
    return (this.peek(sessionId, agentName)?.entries ?? []).slice(-limit);
  }

  async countEntries(sessionId: string, agentName: string): Promise<number> {
    return this.peek(sessionId, agentName)?.entries.length ?? 0;
  }

  async listEntries(sessionId: string, agentName: string, skip: number, limit: number): Promise<AgentContextEntry[]> {
    return (this.peek(sessionId, agentName)?.entries ?? []).slice(skip, skip + limit);
  }

  async getSummary(sessionId: string, agentName: string): Promise<AgentContextSummary | undefined> {
    return this.peek(sessionId, agentName)?.summary;
  }

  async saveSummary(sessionId: string, agentName: string, summary: AgentContextSummary): Promise<void> {
    this.bucket(sessionId, agentName).summary = summary;
  }

  async commitCompression(
    sessionId: string,
    agentName: string,
    input: AgentContextCompressionInput,
  ): Promise<boolean> {
    const b = this.peek(sessionId, agentName);
    if (!b) return false;
    if (
      input.expectedHistoryVersion !== undefined &&
      b.historyVersion !== input.expectedHistoryVersion
    ) {
      // Legacy buckets that never recorded a version are compatible with version 0.
      if (!(b.historyVersion === undefined && input.expectedHistoryVersion === 0)) return false;
    }
    const currentCursor = b.summary?.summarizedSeq ?? 0;
    if (currentCursor !== (input.expectedCursor ?? 0)) return false;
    const cursor = input.summary.summarizedSeq ?? 0;
    b.summary = { ...input.summary };
    b.entries = b.entries.filter((e) => (e.seq ?? 0) > cursor);
    return true;
  }

  async trim(sessionId: string, agentName: string, keepLast: number): Promise<void> {
    const b = this.bucket(sessionId, agentName);
    b.entries = b.entries.slice(-keepLast);
  }

  async clear(sessionId: string, agentName?: string): Promise<number> {
    let deleted = 0;
    for (const k of [...this.buckets.keys()]) {
      if (k.startsWith(`${sessionId}:`) && (agentName === undefined || k.endsWith(`:${agentName}`))) {
        this.buckets.delete(k);
        deleted += 1;
      }
    }
    return deleted;
  }
}
