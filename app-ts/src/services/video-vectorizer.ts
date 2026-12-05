import { createHash } from "node:crypto";
import { config } from "../config/index.js";
import type { QuotaService } from "./quota.js";
import { createLogger } from "../logger.js";
import type { RAGService } from "../rag/service.js";
import type { KgSourceStore } from "../repository/kg-sources.js";
import {
  type VecPageRecord,
  type VecTaskRecord,
  type VecTaskStep,
  type VectorTaskRepository,
  newVecTaskId,
} from "../repository/vector-tasks.js";

const log = createLogger("VEC");

/**
 * Per-page video vectorization — the AI side's successor of the Python
 * VectorPageService. Pipeline per (bvid, cid):
 *   init guard → ASR delegate (app-user) when content missing → delete old
 *   vectors → chunk + embed + insert (RAGService.addVideoContent, idempotent
 *   delete-then-insert) → bookkeeping done/failed.
 * Task state lives in the vector task repository (Mongo preferred); progress
 * is step-level like the Python tracker. Triggered by the Redis
 * `bili:page_ready` subscriber and by POST /vec/page/create|revector.
 *
 * RED LINE: acquisition (download/ffmpeg/DashScope) stays in app-user — this
 * service only orchestrates and writes Milvus + its own bookkeeping.
 */

export class VecError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export interface VecPageStatus {
  exists: boolean;
  bvid?: string;
  cid?: number;
  page_index?: number;
  page_title?: string;
  is_processed: boolean;
  content_preview?: string;
  is_vectorized: "pending" | "processing" | "done" | "failed";
  vectorized_at?: string;
  vector_chunk_count: number;
  vector_error?: string;
}

export interface VecTaskStatus {
  task_id: string;
  status: VecTaskRecord["status"];
  progress: number;
  message: string;
  steps: VecTaskStep[];
  result?: Record<string, unknown>;
  error?: string;
}

/** Recovery sweep options (boot + periodic). */
export interface VecRecoveryOptions {
  /** task/page records idle for longer than this are considered abandoned */
  staleMs: number;
  /** max records revived per sweep */
  limit: number;
  /** max recovery attempts per task before it ends as an explicit failure */
  maxAttempts?: number;
  /** boot sweep: revive recent pending tasks too (events were lost before restart) */
  includePending?: boolean;
  /** test seam */
  now?: number;
}

export interface VecRecoveryReport {
  scannedTasks: number;
  resumed: number;
  failed: number;
  stalePages: number;
  skipped: number;
}

/** ASR delegation contract — default implementation calls app-user over HTTP. */
export interface AsrDelegate {
  ensureAsr(uid: string, bvid: string, cid: number, pageIndex: number, pageTitle: string): Promise<void>;
}

export class VideoVectorizerService {
  private readonly rag: Pick<RAGService, "addVideoContent" | "deletePageVectors" | "deleteVideo">;
  private readonly sources: KgSourceStore;
  private readonly tasks: VectorTaskRepository;
  private readonly asr: AsrDelegate;
  private readonly countPage?: (bvid: string, pageIndex: number) => Promise<number>;
  /** bounded pipeline concurrency (protects the embedding gateway + Milvus) */
  private readonly semaphore: Semaphore;
  private readonly quota?: QuotaService;
  /** taskIds with a live pipeline in THIS process (recovery must not double-run them) */
  private readonly activeTasks = new Set<string>();

  constructor(deps: {
    rag: Pick<RAGService, "addVideoContent" | "deletePageVectors" | "deleteVideo">;
    sources: KgSourceStore;
    tasks: VectorTaskRepository;
    asr?: AsrDelegate;
    /** page-level Milvus count (self-heal); absent = heal checks disabled */
    countPageVectors?: (bvid: string, pageIndex: number) => Promise<number>;
    /** 会员向量化配额；absent = 不限 */
    quota?: QuotaService;
  }) {
    this.rag = deps.rag;
    this.sources = deps.sources;
    this.tasks = deps.tasks;
    this.asr = deps.asr ?? new AppBiliAsrDelegate();
    this.countPage = deps.countPageVectors;
    this.quota = deps.quota;
    this.semaphore = new Semaphore(Math.max(1, config.vectorize.concurrency));
  }

  /**
   * Idempotent vectorization task. Returns task_id=null with "Already up to
   * date" when the page is done and the ASR content has not changed.
   */
  async createTask(input: {
    uid: string;
    bvid: string;
    cid: number;
    pageIndex?: number;
    pageTitle?: string;
  }): Promise<{ task_id: string | null; message: string }> {
    const { uid, bvid, cid } = input;
    const pageIndex = input.pageIndex ?? 0;
    const transcript = await this.sources.getLatest(bvid, cid);
    const pageTitle = input.pageTitle || transcript?.pageTitle || `P${pageIndex + 1}`;

    const existing = await this.tasks.getPage(bvid, cid);
    if (existing?.status === "done" && existing.contentHash !== undefined) {
      const unchanged = transcript ? existing.contentHash === sha1(transcript.content) : false;
      if (unchanged) {
        return { task_id: null, message: "Already up to date" };
      }
    }

    // 向量化配额：超限 → 顺延（不报错、不建任务；次日 page_ready 或手动重试即续上）
    if (this.quota) {
      const gate = await this.quota.peekKind(uid, "vectorize");
      if (gate?.verdict === "quota_exceeded") {
        log.warn(`[VEC] daily quota exceeded uid=${uid} bvid=${bvid} cid=${cid} — page deferred`);
        return { task_id: null, message: `今日向量化额度已用完（${gate.limit} 分P/日），明日 0 点自动恢复` };
      }
      await this.quota.consumeKind(uid, "vectorize");
    }

    const record: VecPageRecord = existing ?? {
      bvid,
      cid,
      pageIndex,
      pageTitle,
      status: "pending",
      chunkCount: 0,
      updatedAt: Date.now(),
    };
    record.pageIndex = pageIndex;
    record.pageTitle = pageTitle;
    record.status = "pending";
    record.error = undefined;
    record.updatedAt = Date.now();
    await this.tasks.upsertPage(record);

    const task = this.newTask(uid, bvid, cid, pageIndex, pageTitle);
    await this.tasks.saveTask(task);
    this.enqueue(task.taskId, uid, bvid, cid, pageIndex, pageTitle);
    return { task_id: task.taskId, message: "Vectorization task created" };
  }

  /** Force re-vectorization — refuses when no ASR content exists yet. */
  async revector(input: { uid: string; bvid: string; cid: number }): Promise<{ task_id: string; message: string }> {
    const { uid, bvid, cid } = input;
    const transcript = await this.sources.getLatest(bvid, cid);
    if (!transcript || transcript.content.trim().length < 50) {
      const record = await this.tasks.getPage(bvid, cid);
      if (!record) throw new VecError(404, "Video page not found");
      throw new VecError(400, "ASR not completed — cannot vectorize");
    }
    const existing = await this.tasks.getPage(bvid, cid);
    const pageIndex = existing?.pageIndex ?? 0;
    const pageTitle = transcript.pageTitle || existing?.pageTitle || `P${pageIndex + 1}`;
    if (this.quota) {
      const gate = await this.quota.peekKind(uid, "vectorize");
      if (gate?.verdict === "quota_exceeded") {
        log.warn(`[VEC] daily quota exceeded uid=${uid} bvid=${bvid} cid=${cid} — revector deferred`);
        throw new VecError(429, `今日向量化额度已用完（${gate.limit} 分P/日），明日 0 点自动恢复`);
      }
      await this.quota.consumeKind(uid, "vectorize");
    }
    const record: VecPageRecord = existing ?? {
      bvid, cid, pageIndex, pageTitle, status: "pending", chunkCount: 0, updatedAt: Date.now(),
    };
    record.status = "pending";
    record.error = undefined;
    record.updatedAt = Date.now();
    await this.tasks.upsertPage(record);

    const task = this.newTask(uid, bvid, cid, pageIndex, pageTitle);
    await this.tasks.saveTask(task);
    this.enqueue(task.taskId, uid, bvid, cid, pageIndex, pageTitle);
    return { task_id: task.taskId, message: "Re-vectorization task created" };
  }

  /** Page status with the Python service's cross-store self-heal. */
  async pageStatus(bvid: string, cid: number): Promise<VecPageStatus> {
    const record = await this.tasks.getPage(bvid, cid);
    if (!record) {
      return { exists: false, is_processed: false, is_vectorized: "pending", vector_chunk_count: 0 };
    }

    let status = record.status;
    let chunkCount = record.chunkCount;
    const transcript = await this.sources.getLatest(bvid, cid);
    const contentExists = !!transcript && transcript.content.trim().length >= 50;

    // self-heal against Milvus (mirrors Python: DB says done but no vectors → failed)
    if ((status === "done" || status === "pending") && this.countPage) {
      const actual = await this.countPage(bvid, record.pageIndex).catch(() => 0);
      if (status === "done" && actual === 0) {
        status = "failed";
        await this.persistPage({ ...record, status, error: "Milvus vector count is 0 — data lost" });
      } else if (status === "pending" && actual > 0 && contentExists) {
        status = "done";
        chunkCount = actual;
        await this.persistPage({ ...record, status, chunkCount: actual, vectorizedAt: Date.now() });
      }
    }

    return {
      exists: true,
      bvid,
      cid,
      page_index: record.pageIndex,
      page_title: record.pageTitle,
      is_processed: contentExists,
      content_preview: contentExists && transcript ? transcript.content.slice(0, 200) : undefined,
      is_vectorized: status,
      vectorized_at: record.vectorizedAt ? new Date(record.vectorizedAt).toISOString() : undefined,
      vector_chunk_count: chunkCount,
      vector_error: record.error,
    };
  }

  /** Poll pipeline task state; uid ownership enforced (IDOR guard). */
  async taskStatus(taskId: string, uid: string): Promise<VecTaskStatus> {
    const task = await this.tasks.getTask(taskId);
    if (!task) throw new VecError(404, "Task not found");
    if (task.uid && task.uid !== uid) throw new VecError(403, "无权访问此任务");

    let message = "Pending";
    if (task.status === "done") message = "Complete";
    else if (task.status === "failed") message = `Failed: ${task.error || "unknown"}`;
    else if (task.status === "processing") message = "Processing...";

    return {
      task_id: task.taskId,
      status: task.status,
      progress: task.progress,
      message,
      steps: task.steps,
      result: task.result,
      error: task.error,
    };
  }

  /** Delete everything known about a video (vectors + bookkeeping). */
  async deleteVideo(bvid: string): Promise<void> {
    await this.rag.deleteVideo(bvid);
    await this.tasks.deletePagesByBvid(bvid);
  }

  /** Wipe the whole video bookkeeping (admin /knowledge/clear companion). */
  async clearAllPages(): Promise<void> {
    await this.tasks.deleteAllPages();
  }

  /** All done pages (for /knowledge/pages/vectorized joining with the scope). */
  async listDonePages(): Promise<VecPageRecord[]> {
    const all = await this.tasks.listAllPages();
    return all.filter((p) => p.status === "done");
  }

  // ── recovery / retry ──────────────────────────────────────────────

  /**
   * Persist a retryable task when a `bili:page_ready` event could not be
   * handled. Nothing is silently dropped: the record lives in vec_tasks as
   * pending, and the recovery sweep (boot + periodic) revives it. Idempotent:
   * a duplicate event for a page with a live/pending task is a no-op.
   */
  async recordFailedEvent(input: {
    uid: string;
    bvid: string;
    cid: number;
    pageIndex?: number;
    pageTitle?: string;
    error: string;
  }): Promise<{ task_id: string; deduped: boolean }> {
    const pageIndex = input.pageIndex ?? 0;
    const pageTitle = input.pageTitle ?? `P${pageIndex + 1}`;
    const now = Date.now();
    // Duplicate-delivery guard: an unfinished task for the same page already covers it.
    const latest = await this.tasks.findLatestTaskForPage(input.bvid, input.cid);
    if (latest && (latest.status === "pending" || latest.status === "processing") && !this.activeTasks.has(latest.taskId)) {
      return { task_id: latest.taskId, deduped: true };
    }
    const task = this.newTask(input.uid, input.bvid, input.cid, pageIndex, pageTitle);
    task.status = "pending";
    task.error = `事件处理失败，等待恢复重试: ${input.error}`.slice(0, 500);
    task.steps = [{ name: "event_failed", status: "failed", progress: 0, at: now }];
    await this.tasks.saveTask(task);
    const existing = await this.tasks.getPage(input.bvid, input.cid);
    await this.persistPage({
      ...(existing ?? {
        bvid: input.bvid,
        cid: input.cid,
        pageIndex,
        pageTitle,
        status: "pending" as const,
        chunkCount: 0,
        updatedAt: now,
      }),
      status: "pending",
      error: task.error,
    });
    log.warn(`[VEC] page_ready handling failed, retryable task persisted task=${task.taskId}: ${input.error}`);
    return { task_id: task.taskId, deduped: false };
  }

  /**
   * Manual retry gate for a FAILED page (POST /vec/page/retry): validates
   * ownership/failure state, then reuses createTask (fresh task, attempts reset,
   * quota still enforced).
   */
  async retryPage(uid: string, bvid: string, cid: number): Promise<{ task_id: string; message: string }> {
    const page = await this.tasks.getPage(bvid, cid);
    if (!page) throw new VecError(404, `Page not found: bvid=${bvid}, cid=${cid}`);
    const latest = await this.tasks.findLatestTaskForPage(bvid, cid);
    if (latest && latest.uid && latest.uid !== uid) throw new VecError(403, "无权重试此页面的任务");
    // Retryable: an explicitly failed page/task, or a pending page that carries an
    // error (event-failure record waiting for the periodic sweep — let the user
    // retry immediately instead of waiting for the next tick).
    const retryable =
      page.status === "failed" || latest?.status === "failed" || (page.status === "pending" && Boolean(page.error));
    if (!retryable) {
      throw new VecError(409, "只有失败或等待恢复的分P任务可以重试（当前状态: " + page.status + "）");
    }
    const result = await this.createTask({
      uid,
      bvid,
      cid,
      pageIndex: page.pageIndex,
      pageTitle: page.pageTitle || undefined,
    });
    if (!result.task_id) throw new VecError(429, result.message);
    return { task_id: result.task_id, message: result.message };
  }

  /**
   * Recovery sweep (boot + periodic): revive work abandoned by a crash/restart
   * or by a lost/never-retried event.
   *  - pending/processing vec_tasks (age filter unless includePending) → reset to
   *    pending, reset the page row and re-enqueue the SAME task id (idempotent:
   *    the pipeline skips unchanged content and rewrites vectors delete-then-insert);
   *  - pages stuck in processing with no resumable task → failed (visible,
   *    retryable via /vec/page/retry) instead of hanging forever.
   * Attempts are capped so a poison task ends failed rather than churning.
   */
  async recoverStale(opts: VecRecoveryOptions): Promise<VecRecoveryReport> {
    const now = opts.now ?? Date.now();
    const staleMs = Math.max(0, opts.staleMs);
    const cutoff = opts.includePending ? null : now - staleMs;
    const limit = Math.max(1, opts.limit);
    const maxAttempts = Math.max(1, opts.maxAttempts ?? 3);
    const report: VecRecoveryReport = { scannedTasks: 0, resumed: 0, failed: 0, stalePages: 0, skipped: 0 };

    let tasks: VecTaskRecord[];
    try {
      tasks = await this.tasks.listRecoverableTasks(cutoff, limit);
    } catch (err) {
      log.error(`[VEC] recovery scan failed: ${err instanceof Error ? err.message : err}`);
      return report;
    }

    const touchedPages = new Set<string>();
    for (const task of tasks) {
      report.scannedTasks += 1;
      if (this.activeTasks.has(task.taskId)) {
        report.skipped += 1;
        continue;
      }
      const attempts = (task.attempts ?? 0) + 1;
      try {
        if (attempts > maxAttempts) {
          await this.failTask(task, `恢复重试次数用尽（${attempts - 1} 次），请手动重试`, attempts);
          report.failed += 1;
          continue;
        }
        const page = await this.tasks.getPage(task.bvid, task.cid);
        await this.persistPage(
          page
            ? { ...page, status: "pending", error: undefined }
            : {
                bvid: task.bvid,
                cid: task.cid,
                pageIndex: task.pageIndex,
                pageTitle: task.pageTitle,
                status: "pending",
                chunkCount: 0,
                updatedAt: now,
              },
        );
        await this.tasks.saveTask({
          ...task,
          status: "pending",
          attempts,
          error: `恢复重试 #${attempts}: 上次执行在重启/超时后中断`,
          updatedAt: now,
        });
        this.enqueue(task.taskId, task.uid, task.bvid, task.cid, task.pageIndex, task.pageTitle);
        touchedPages.add(`${task.bvid}:${task.cid}`);
        report.resumed += 1;
        log.warn(`[VEC] recovered stale task task=${task.taskId} bvid=${task.bvid} page=${task.pageIndex} attempt=${attempts}`);
      } catch (err) {
        report.failed += 1;
        log.error(`[VEC] recovery failed task=${task.taskId}: ${err instanceof Error ? err.message : err}`);
      }
    }

    // Pages stuck in processing without any resumable task (e.g. task row lost):
    // surface them as failed so they stop hanging the UI and can be retried.
    try {
      const stalePages = await this.tasks.listStaleProcessingPages(now - staleMs, limit);
      for (const page of stalePages) {
        if (touchedPages.has(`${page.bvid}:${page.cid}`)) continue;
        await this.persistPage({
          ...page,
          status: "failed",
          error: "页面向量化在重启/超时后停止（无任务记录），请重试",
        });
        report.stalePages += 1;
      }
    } catch (err) {
      log.error(`[VEC] stale page scan failed: ${err instanceof Error ? err.message : err}`);
    }

    if (report.scannedTasks > 0 || report.stalePages > 0) {
      log.info(
        `[VEC] recovery sweep scanned=${report.scannedTasks} resumed=${report.resumed} failed=${report.failed} stale_pages=${report.stalePages} skipped=${report.skipped}`,
      );
    }
    return report;
  }

  // ── pipeline ───────────────────────────────────────────────────────

  private newTask(uid: string, bvid: string, cid: number, pageIndex: number, pageTitle: string): VecTaskRecord {
    const now = Date.now();
    return {
      taskId: newVecTaskId(),
      uid,
      bvid,
      cid,
      pageIndex,
      pageTitle,
      status: "pending",
      progress: 0,
      steps: [],
      createdAt: now,
      updatedAt: now,
    };
  }

  /** Start a pipeline exactly once per task id in this process. */
  private enqueue(taskId: string, uid: string, bvid: string, cid: number, pageIndex: number, pageTitle: string): void {
    if (this.activeTasks.has(taskId)) return;
    this.activeTasks.add(taskId);
    void this.runPipeline(taskId, uid, bvid, cid, pageIndex, pageTitle)
      .catch((err) => log.error(`[VEC] pipeline crashed task=${taskId}: ${err instanceof Error ? err.message : err}`))
      .finally(() => this.activeTasks.delete(taskId));
  }

  /** Explicit terminal failure for a task + its page row. */
  private async failTask(task: VecTaskRecord, error: string, attempts: number): Promise<void> {
    await this.tasks.saveTask({ ...task, status: "failed", error, attempts, updatedAt: Date.now() });
    const page = await this.tasks.getPage(task.bvid, task.cid);
    if (page) await this.persistPage({ ...page, status: "failed", error });
    log.error(`[VEC] task failed permanently task=${task.taskId}: ${error}`);
  }

  private async runPipeline(
    taskId: string,
    uid: string,
    bvid: string,
    cid: number,
    pageIndex: number,
    pageTitle: string,
  ): Promise<void> {
    const release = await this.semaphore.acquire();
    try {
      await this.start(taskId, "init");
      const record = await this.tasks.getPage(bvid, cid);
      if (!record) throw new Error(`page record missing: bvid=${bvid}, cid=${cid}`);

      // idempotency: done + unchanged content → skip
      const transcript0 = await this.sources.getLatest(bvid, cid);
      if (
        record.status === "done" &&
        record.contentHash !== undefined &&
        transcript0 &&
        record.contentHash === sha1(transcript0.content)
      ) {
        await this.complete(taskId, { skipped: true, message: "Already up to date" }, 100);
        return;
      }
      await this.persistPage({ ...record, status: "processing", error: undefined });
      await this.finishStep(taskId, "init");

      // Phase: ASR (content must exist in Mongo — delegate to app-user if not)
      let transcript = transcript0;
      if (!transcript || transcript.content.trim().length < 50) {
        await this.start(taskId, "asr");
        await this.asr.ensureAsr(uid, bvid, cid, pageIndex, pageTitle);
        transcript = await this.sources.getLatest(bvid, cid);
        if (!transcript || transcript.content.trim().length < 50) {
          throw new Error(`ASR completed but no content saved for bvid=${bvid}, cid=${cid}`);
        }
        await this.finishStep(taskId, "asr");
      }

      // Phase: replace vectors
      await this.progress(taskId, 40);
      await this.start(taskId, "vec", 30);
      const contentHash = sha1(transcript.content);
      await this.rag.deletePageVectors(bvid, pageIndex).catch((err) => {
        log.warn(`[${bvid}] failed to delete old vectors: ${err instanceof Error ? err.message : err}`);
      });
      await this.progress(taskId, 60);

      const chunkCount = await this.rag.addVideoContent(
        { bvid, cid, title: pageTitle, content: transcript.content, source: "asr" },
        pageIndex,
        pageTitle,
      );
      await this.finishStep(taskId, "vec");

      const done = await this.tasks.getPage(bvid, cid);
      await this.persistPage({
        ...(done ?? record),
        status: "done",
        chunkCount,
        contentHash,
        error: undefined,
        vectorizedAt: Date.now(),
      });
      await this.complete(taskId, { chunk_count: chunkCount }, 100);
      log.info(`[VEC] done bvid=${bvid} cid=${cid} page=${pageIndex} chunks=${chunkCount}`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log.error(`[VEC] failed bvid=${bvid} cid=${cid}: ${message}`);
      await this.fail(taskId, message);
      const record = await this.tasks.getPage(bvid, cid);
      // A RECOVERED task that fails again is scheduled for another sweep (bounded
      // by maxAttempts) instead of going terminal on the first retry; a first-run
      // failure keeps the historical immediate-failure semantics.
      const task = await this.loadTask(taskId);
      const attempts = task?.attempts ?? 0;
      const maxAttempts = Math.max(1, config.vectorize.recovery?.maxAttempts ?? 3);
      if (record && task && attempts > 0 && attempts < maxAttempts) {
        await this.persistPage({ ...record, status: "pending", error: message });
        await this.tasks.saveTask({ ...task, status: "pending", error: message, updatedAt: Date.now() });
      } else if (record) {
        await this.persistPage({ ...record, status: "failed", error: message });
      }
    } finally {
      release();
    }
  }

  private async persistPage(record: VecPageRecord): Promise<void> {
    await this.tasks.upsertPage({ ...record, updatedAt: Date.now() });
  }

  private async loadTask(taskId: string): Promise<VecTaskRecord | undefined> {
    return this.tasks.getTask(taskId);
  }

  private async start(taskId: string, name: string, progress = 0): Promise<void> {
    const task = await this.loadTask(taskId);
    if (!task) return;
    task.status = "processing";
    task.progress = Math.max(task.progress, progress);
    task.steps = [...task.steps, { name, status: "processing", progress: 0, at: Date.now() }];
    task.updatedAt = Date.now();
    await this.tasks.saveTask(task);
  }

  private async finishStep(taskId: string, name: string, progress = 100): Promise<void> {
    const task = await this.loadTask(taskId);
    if (!task) return;
    task.steps = task.steps.map((s) => (s.name === name && s.status === "processing" ? { ...s, status: "done", progress } : s));
    task.updatedAt = Date.now();
    await this.tasks.saveTask(task);
  }

  private async progress(taskId: string, value: number): Promise<void> {
    const task = await this.loadTask(taskId);
    if (!task) return;
    task.progress = value;
    task.updatedAt = Date.now();
    await this.tasks.saveTask(task);
  }

  private async complete(taskId: string, result: Record<string, unknown>, progress: number): Promise<void> {
    const task = await this.loadTask(taskId);
    if (!task) return;
    task.status = "done";
    task.progress = progress;
    task.result = result;
    task.error = undefined;
    task.updatedAt = Date.now();
    await this.tasks.saveTask(task);
  }

  private async fail(taskId: string, error: string): Promise<void> {
    const task = await this.loadTask(taskId);
    if (!task) return;
    task.status = "failed";
    task.error = error;
    task.updatedAt = Date.now();
    await this.tasks.saveTask(task);
  }
}

// ── ASR delegation (app-user) — mirrors the Python service's HTTP flow ──

export class AppBiliAsrDelegate implements AsrDelegate {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly pollIntervalMs: number;

  constructor(opts?: { baseUrl?: string; timeoutMs?: number; pollIntervalMs?: number }) {
    this.baseUrl = (opts?.baseUrl ?? config.appBili.baseUrl).replace(/\/$/, "");
    this.timeoutMs = opts?.timeoutMs ?? config.vectorize.asrTimeoutMs;
    this.pollIntervalMs = opts?.pollIntervalMs ?? config.vectorize.pollIntervalMs;
  }

  async ensureAsr(uid: string, bvid: string, cid: number, pageIndex: number, pageTitle: string): Promise<void> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (uid && uid !== "0") headers["X-Uid"] = uid;
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const res = await fetch(`${this.baseUrl}/asr/create`, {
      method: "POST",
      headers,
      body: JSON.stringify({ bvid, cid, page_index: pageIndex, page_title: pageTitle }),
      signal: timeout,
    });
    if (!res.ok) throw new Error(`app-user /asr/create HTTP ${res.status}`);
    const created = (await res.json()) as { task_id?: string; status?: string };
    if (created.status === "done") return;
    if (!created.task_id) throw new Error("app-user /asr/create returned no task_id");

    const deadline = Date.now() + this.timeoutMs;
    while (Date.now() < deadline) {
      const st = await fetch(`${this.baseUrl}/asr/status/${created.task_id}`, {
        headers,
        signal: timeout,
      });
      if (!st.ok) throw new Error(`app-user /asr/status HTTP ${st.status}`);
      const body = (await st.json()) as { status?: string; message?: string };
      if (body.status === "done") return;
      if (body.status === "failed") throw new Error(`ASR failed: ${body.message ?? "unknown"}`);
      await sleep(Math.min(this.pollIntervalMs, Math.max(0, deadline - Date.now())));
    }
    throw new Error(`ASR timed out after ${Math.round(this.timeoutMs / 1000)}s: bvid=${bvid}, cid=${cid}`);
  }
}

// ── helpers ──────────────────────────────────────────────────────────

function sha1(text: string): string {
  return createHash("sha1").update(text, "utf8").digest("hex");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class Semaphore {
  private active = 0;
  private readonly waiters: (() => void)[] = [];

  constructor(private readonly limit: number) {}

  async acquire(): Promise<() => void> {
    if (this.active < this.limit) {
      this.active += 1;
      return () => this.release();
    }
    await new Promise<void>((resolve) => this.waiters.push(resolve));
    this.active += 1;
    return () => this.release();
  }

  private release(): void {
    this.active -= 1;
    this.waiters.shift()?.();
  }
}
