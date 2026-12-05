import type { KgBuildRecoveryReport, KgService } from "../kg/service.js";
import { createLogger } from "../logger.js";

const log = createLogger("KG_RECOVERY");

/** Schedule knobs for the KG build recovery sweeps (config.kg.recovery). */
export interface KgRecoveryScheduleOptions {
  /** periodic sweep interval; 0 = boot sweep only */
  intervalMs: number;
  /** a processing build idle longer than this is considered abandoned */
  staleMs: number;
  /** max builds revived per sweep */
  limit?: number;
  /** max recovery attempts per build */
  maxAttempts?: number;
}

/**
 * Periodic self-healing for KG builds (kg_builds). A build row left
 * `processing` by a restart permanently blocks that user's next build through
 * the single-active guard; the sweep revives it against the persisted scope
 * (folder ids / explicit cloud selection) and caps retries.
 */
export class KgRecoveryService {
  private timer: NodeJS.Timeout | null = null;
  private sweeping = false;

  constructor(
    private readonly kg: Pick<KgService, "recoverStaleBuilds">,
    private readonly opts: KgRecoveryScheduleOptions,
  ) {}

  async runOnce(): Promise<KgBuildRecoveryReport> {
    const empty: KgBuildRecoveryReport = { scanned: 0, resumed: 0, failed: 0, skipped: 0 };
    if (this.sweeping) return empty;
    this.sweeping = true;
    try {
      return await this.kg.recoverStaleBuilds({
        staleMs: this.opts.staleMs,
        limit: this.opts.limit ?? 10,
        ...(this.opts.maxAttempts !== undefined ? { maxAttempts: this.opts.maxAttempts } : {}),
      });
    } catch (err) {
      log.error(`[KG_RECOVERY] sweep failed: ${err instanceof Error ? err.message : err}`);
      return empty;
    } finally {
      this.sweeping = false;
    }
  }

  async start(): Promise<void> {
    await this.runOnce();
    if (this.opts.intervalMs > 0) {
      this.timer = setInterval(() => void this.runOnce(), this.opts.intervalMs);
      this.timer.unref?.();
    }
    log.info(
      `[KG_RECOVERY] started interval=${this.opts.intervalMs}ms staleMs=${this.opts.staleMs} limit=${this.opts.limit ?? 10}`,
    );
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
