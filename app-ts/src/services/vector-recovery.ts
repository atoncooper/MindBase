import type { VecRecoveryReport, VideoVectorizerService } from "./video-vectorizer.js";
import { createLogger } from "../logger.js";

const log = createLogger("VEC_RECOVERY");

/** Schedule knobs for the vectorization recovery sweeps (config.vectorize.recovery). */
export interface VectorRecoveryScheduleOptions {
  /** periodic sweep interval; 0 = boot sweep only */
  intervalMs: number;
  /** a pending/processing record idle longer than this is considered abandoned */
  staleMs: number;
  /** max records revived per sweep */
  limit?: number;
  /** max recovery attempts per task */
  maxAttempts?: number;
}

/**
 * Periodic self-healing for the per-page vectorization pipeline.
 *
 * Why: tasks live in Mongo (vec_tasks/vec_pages) but execution is in-process. A
 * restart, OOM, or a lost bili:page_ready event used to leave records stuck in
 * pending/processing forever (no scheduler ever looked at them again). This
 * service runs one sweep at boot (includePending: events lost while the service
 * was down) and then on a fixed interval (stale processing rows).
 */
export class VectorRecoveryService {
  private timer: NodeJS.Timeout | null = null;
  private sweeping = false;

  constructor(
    private readonly vectorizer: VideoVectorizerService,
    private readonly opts: VectorRecoveryScheduleOptions,
  ) {}

  /** One sweep; never throws (the vectorizer logs its own failures). */
  async runOnce(includePending = false): Promise<VecRecoveryReport> {
    const empty: VecRecoveryReport = { scannedTasks: 0, resumed: 0, failed: 0, stalePages: 0, skipped: 0 };
    if (this.sweeping) return empty;
    this.sweeping = true;
    try {
      return await this.vectorizer.recoverStale({
        staleMs: this.opts.staleMs,
        limit: this.opts.limit ?? 20,
        ...(this.opts.maxAttempts !== undefined ? { maxAttempts: this.opts.maxAttempts } : {}),
        includePending,
      });
    } catch (err) {
      log.error(`[VEC_RECOVERY] sweep failed: ${err instanceof Error ? err.message : err}`);
      return empty;
    } finally {
      this.sweeping = false;
    }
  }

  /** Boot sweep first (pending + stale), then the periodic ticker. */
  async start(): Promise<void> {
    await this.runOnce(true);
    if (this.opts.intervalMs > 0) {
      this.timer = setInterval(() => void this.runOnce(false), this.opts.intervalMs);
      // never keep the process alive just for the sweep
      this.timer.unref?.();
    }
    log.info(
      `[VEC_RECOVERY] started interval=${this.opts.intervalMs}ms staleMs=${this.opts.staleMs} limit=${this.opts.limit ?? 20}`,
    );
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
