import { randomUUID } from "node:crypto";
import { config } from "../config/index.js";
import { createLogger } from "../logger.js";
import type { KgBuildRecord, KgBuildResult } from "./types.js";
import type { KgGraphRepository } from "../repository/kg-graph.js";
import type { KgSourceStore } from "../repository/kg-sources.js";
import type { CloudDocContent, KgCloudSourceStore } from "../repository/kg-cloud-sources.js";
import type { KgDocRepository } from "../repository/kg-docs.js";
import type { KgBuildRepository } from "../repository/kg-builds.js";
import type { KgExtractor } from "./extractor.js";
import { resolveExtraction } from "./resolver.js";
import type { KgEntityIndex } from "../repository/kg-entity-index.js";
import type { EmbeddingsClient } from "../llm/embeddings.js";

const log = createLogger("KG");

/**
 * KgService — build orchestration + stats + visualization subgraph, port of
 * app/services/kg/service.py (the build/query facade).
 *
 * Pipeline: POST /knowledge/kg/build → scope resolve (via app-kg) → task
 * record persisted `processing` synchronously → background run: select
 * pending pages (MySQL kg bookkeeping) → concurrent per-page extraction with
 * failure isolation (a failed page is retryable, never aborts the batch) →
 * per-page: idempotency check → ASR text → delete-before-write → LLM extract
 * → resolver → graph writes → entity-vector upsert (best-effort) → done.
 *
 * The returned `completion` promise settles when the whole run settles
 * (never rejects) — the test seam, mirroring CloudDocumentService.
 * Deviation from Python: the single-active guard is per-uid (Mongo-backed)
 * instead of one global in-process task — matches the per-uid status view.
 */

export interface SubgraphNode {
  eid: string;
  name: string;
  type: string;
  description: string;
  degree: number;
}

export interface SubgraphEdge {
  src: string;
  dst: string;
  relType: string;
}

export interface SubgraphResult {
  available: boolean;
  center: string | null;
  nodes: SubgraphNode[];
  edges: SubgraphEdge[];
}

export interface KgServiceDeps {
  graph: KgGraphRepository;
  extractor: KgExtractor;
  sources: KgSourceStore;
  /** null = app-cloud not configured → cloud builds answer 503 */
  cloudSources: KgCloudSourceStore | null;
  /** per-cloud-document extraction ledger (idempotency by content hash) */
  docs: KgDocRepository;
  builds: KgBuildRepository;
  /** entity index may be absent (Milvus down) — vectors become best-effort */
  index: KgEntityIndex | null;
  embeddings: EmbeddingsClient;
}

/** Typed error the HTTP layer maps to a status code (service must not import http/). */
export class KgServiceError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Knowledge origin for a build. */
export type KgBuildSource = "bilibili" | "cloud";

export interface BuildStartOptions {
  /** knowledge origin; default bilibili (keeps the pre-cloud API contract) */
  source?: KgBuildSource;
  /** bilibili scope: favorite folders (empty = all non-deleted folders) */
  folderIds?: number[];
  /** cloud scope: specific documents (empty/absent = the whole drive) */
  uploadUuids?: string[];
}

/** One cloud document selected for a build: listing metadata, or the already
 * fetched content on the explicit upload_uuids path (avoids a second fetch). */
export interface CloudDocBuildTarget {
  uploadUuid: string;
  title?: string;
  contentHash?: string;
  preloaded?: CloudDocContent;
}

export interface BuildStartResult {
  taskId: string;
  reused: boolean;
  /** resolves when this new run settles (done/failed); never rejects.
   * Absent when an active task was reused. */
  completion?: Promise<void>;
}

export interface KgBuildRecoveryOptions {
  /** processing rows older than this are considered abandoned */
  staleMs: number;
  /** max builds revived per sweep */
  limit: number;
  /** max recovery attempts per build before it is failed permanently */
  maxAttempts?: number;
  /** test seam */
  now?: number;
}

export interface KgBuildRecoveryReport {
  scanned: number;
  resumed: number;
  failed: number;
  skipped: number;
}

export class KgService {
  /** taskIds whose background run is live in THIS process (avoid double-resume). */
  private readonly running = new Set<string>();

  constructor(private readonly deps: KgServiceDeps) {}

  /** Register a background run so the recovery sweep never double-enqueues it. */
  private track(taskId: string, run: Promise<void>): Promise<void> {
    this.running.add(taskId);
    return run.finally(() => {
      this.running.delete(taskId);
    });
  }

  /** Neo4j reachable (checked through the graph store's stats round-trip). */
  async isAvailable(): Promise<boolean> {
    try {
      await this.deps.graph.stats();
      return true;
    } catch {
      return false;
    }
  }

  /** Trigger a build for the user's favorite folders (source=bilibili, the
   * default) or cloud-drive documents (source=cloud). Reuses the active task
   * when one is still running. Throws KgServiceError(503/404) on
   * unavailable/empty scope. */
  async startBuild(uid: string, opts: BuildStartOptions = {}): Promise<BuildStartResult> {
    const source = opts.source ?? "bilibili";
    if (!(await this.isAvailable())) {
      throw new KgServiceError(503, "知识图谱存储不可用（Neo4j 未连接）");
    }
    const active = await this.deps.builds.findActive(uid);
    if (active) {
      return { taskId: active.taskId, reused: true };
    }
    if (source === "cloud") {
      return this.startCloudBuild(uid, opts.uploadUuids ?? []);
    }
    return this.startVideoBuild(uid, opts.folderIds);
  }

  /** Video path: resolve favorite scope → record processing → background run. */
  private async startVideoBuild(uid: string, folderIds: number[] | undefined): Promise<BuildStartResult> {
    const bvids = await this.deps.graph.resolveScope(uid, folderIds ?? []);
    if (bvids.length === 0) {
      throw new KgServiceError(404, "未找到已同步的收藏夹视频，请先执行收藏夹同步");
    }

    const now = Date.now();
    const record: KgBuildRecord = {
      taskId: randomUUID(),
      uid,
      source: "bilibili",
      folderIds: folderIds ?? [],
      bvidCount: bvids.length,
      status: "processing",
      progress: 0,
      currentStep: "init",
      steps: [],
      createdAt: now,
      updatedAt: now,
    };
    await this.deps.builds.save(record);
    const completion = this.track(record.taskId, this.runVideo(record, bvids));
    log.info(`[KG] build started task_id=${record.taskId} uid=${uid} bvids=${bvids.length}`);
    return { taskId: record.taskId, reused: false, completion };
  }

  /** Cloud path: enumerate parsed documents → record processing → background run. */
  private async startCloudBuild(uid: string, uploadUuids: string[]): Promise<BuildStartResult> {
    const targets = await this.collectCloudDocs(uid, uploadUuids);
    if (targets.length === 0) {
      throw new KgServiceError(404, "云盘中未找到可解析正文的文档，请先上传并等待解析完成");
    }

    const now = Date.now();
    const record: KgBuildRecord = {
      taskId: randomUUID(),
      uid,
      source: "cloud",
      folderIds: [],
      bvidCount: 0,
      docCount: targets.length,
      ...(uploadUuids.length > 0 ? { uploadUuids: [...uploadUuids] } : {}),
      status: "processing",
      progress: 0,
      currentStep: "init",
      steps: [],
      createdAt: now,
      updatedAt: now,
    };
    await this.deps.builds.save(record);
    const completion = this.track(record.taskId, this.runCloud(record, targets));
    log.info(`[KG] cloud build started task_id=${record.taskId} uid=${uid} docs=${targets.length}`);
    return { taskId: record.taskId, reused: false, completion };
  }

  /** Resolve the cloud-doc target list: explicit upload_uuids are read one by
   * one (404 → failed item), otherwise page the whole drive up to cloudMaxDocs. */
  private async collectCloudDocs(uid: string, uploadUuids: string[]): Promise<CloudDocBuildTarget[]> {
    const cloud = this.deps.cloudSources;
    if (!cloud) {
      throw new KgServiceError(503, "云盘文档服务未配置，暂时无法构建云盘知识点");
    }
    if (uploadUuids.length > 0) {
      const targets: CloudDocBuildTarget[] = [];
      const seen = new Set<string>();
      for (const uploadUuid of uploadUuids) {
        if (!uploadUuid || seen.has(uploadUuid)) continue;
        seen.add(uploadUuid);
        try {
          const doc = await cloud.getDocument(uid, uploadUuid);
          targets.push(doc ? { uploadUuid, preloaded: doc } : { uploadUuid });
        } catch (err) {
          log.warn(`[KG] cloud doc lookup failed upload_uuid=${uploadUuid}: ${err instanceof Error ? err.message : err}`);
          targets.push({ uploadUuid });
        }
      }
      return targets;
    }

    const pageSize = Math.max(Math.floor(config.kg.cloudListPageSize), 1);
    const maxDocs = Math.max(Math.floor(config.kg.cloudMaxDocs), 1);
    const targets: CloudDocBuildTarget[] = [];
    let cursor: string | undefined;
    while (targets.length < maxDocs) {
      const limit = Math.min(pageSize, maxDocs - targets.length);
      const page = await cloud.listDocuments(uid, { limit, cursor });
      for (const item of page.items) {
        if (!item.uploadUuid) continue;
        targets.push({ uploadUuid: item.uploadUuid, title: item.title, contentHash: item.contentHash });
      }
      if (!page.nextCursor || page.items.length === 0) break;
      cursor = page.nextCursor;
    }
    return targets.slice(0, maxDocs);
  }

  get(taskId: string, uid: string): Promise<KgBuildRecord | undefined> {
    return this.deps.builds.get(taskId, uid);
  }

  active(uid: string): Promise<KgBuildRecord | undefined> {
    return this.deps.builds.findActive(uid);
  }

  /**
   * Recovery sweep (boot + periodic): revive builds left `processing` by a
   * crash/restart. Reuses the SAME task record (idempotent — per-page/per-doc
   * pipelines skip unchanged work), re-resolves the original scope, and caps the
   * attempts so a poison build ends as an explicit `failed` instead of looping.
   * Never throws: a sweep failure is logged and the other records continue.
   */
  async recoverStaleBuilds(opts: KgBuildRecoveryOptions): Promise<KgBuildRecoveryReport> {
    const now = opts.now ?? Date.now();
    const cutoff = now - Math.max(0, opts.staleMs);
    const maxAttempts = Math.max(1, opts.maxAttempts ?? 2);
    const report: KgBuildRecoveryReport = { scanned: 0, resumed: 0, failed: 0, skipped: 0 };

    let stale: KgBuildRecord[];
    try {
      stale = await this.deps.builds.listStaleProcessing(cutoff, Math.max(1, opts.limit));
    } catch (err) {
      log.error("[KG] recovery scan failed: " + (err instanceof Error ? err.message : String(err)));
      return report;
    }

    for (const record of stale) {
      report.scanned += 1;
      if (this.running.has(record.taskId)) {
        report.skipped += 1;
        continue;
      }
      const attempts = (record.attempts ?? 0) + 1;
      const reset: KgBuildRecord = {
        ...record,
        attempts,
        status: "processing",
        progress: 0,
        currentStep: "recovered",
        error: undefined,
        steps: [...record.steps.slice(-48), { name: "recovered", status: "processing", progress: 0, at: now }],
        updatedAt: now,
      };
      if (attempts > maxAttempts) {
        await this.deps.builds
          .save({ ...reset, status: "failed", error: `恢复重试次数用尽（${attempts - 1} 次），请重新触发构建`, updatedAt: now })
          .catch((err) => log.error("[KG] recovery persist failed: " + (err instanceof Error ? err.message : String(err))));
        report.failed += 1;
        continue;
      }
      try {
        if (record.source === "cloud") {
          const targets = await this.collectCloudDocs(record.uid, record.uploadUuids ?? []);
          if (targets.length === 0) throw new Error("云盘文档范围内没有可恢复的目标文件");
          reset.docCount = targets.length;
          await this.deps.builds.save(reset);
          void this.track(record.taskId, this.runCloud(reset, targets));
        } else {
          const bvids = await this.deps.graph.resolveScope(record.uid, record.folderIds);
          if (bvids.length === 0) throw new Error("收藏夹范围内没有可恢复的视频（请先同步收藏夹）");
          reset.bvidCount = bvids.length;
          await this.deps.builds.save(reset);
          void this.track(record.taskId, this.runVideo(reset, bvids));
        }
        report.resumed += 1;
        log.warn(
          `[KG] recovered stale build task_id=${record.taskId} uid=${record.uid} source=${record.source} attempt=${attempts}`,
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        await this.deps.builds
          .save({ ...reset, status: "failed", error: `恢复失败: ${message}`, updatedAt: now })
          .catch((saveErr) => log.error("[KG] recovery persist failed: " + (saveErr instanceof Error ? saveErr.message : String(saveErr))));
        report.failed += 1;
        log.error(`[KG] recovery failed task_id=${record.taskId}: ${message}`);
      }
    }
    if (report.scanned > 0) {
      log.info(
        `[KG] recovery sweep scanned=${report.scanned} resumed=${report.resumed} failed=${report.failed} skipped=${report.skipped}`,
      );
    }
    return report;
  }

  /** Background video run: per-page concurrency + failure isolation + progress.
   * Never throws — the completion promise exists so tests can await it. */
  private async runVideo(record: KgBuildRecord, bvids: string[]): Promise<void> {
    const save = async (patch: Partial<KgBuildRecord>): Promise<void> => {
      await this.deps.builds
        .save({ ...record, ...patch, updatedAt: Date.now() })
        .catch((err) => log.error(`[KG] failed to persist build state: ${err instanceof Error ? err.message : err}`));
    };
    try {
      const pages = await this.deps.graph.selectPendingPages(bvids, config.kg.pageBatchSize);
      const total = pages.length;
      log.info(`[KG] pending pages=${total} task_id=${record.taskId}`);
      if (total === 0) {
        record.status = "done";
        record.result = { total: 0, message: "所有分P已是最新" };
        await save({ status: record.status, result: record.result });
        return;
      }

      let ok = 0;
      let failed = 0;
      const sem = new Semaphore(Math.max(config.kg.concurrency, 1));

      await Promise.all(
        pages.map((page) =>
          sem.acquire(async () => {
            try {
              await this.processPage(page.bvid, page.cid, page.pageIndex, page.pageTitle, page.version);
              ok += 1;
            } catch (err) {
              failed += 1;
              log.error(`[KG] page failed bvid=${page.bvid} p${page.pageIndex}: ${err instanceof Error ? err.message : err}`);
            } finally {
              const done = ok + failed;
              const progress = Math.floor((done * 100) / total);
              const currentStep = `extract:${page.bvid}:p${page.pageIndex}`;
              record.progress = progress;
              record.currentStep = currentStep;
              record.steps = [...record.steps, { name: currentStep, status: "done", progress, at: Date.now() }];
              await save({ progress, currentStep, steps: record.steps });
            }
          }),
        ),
      );

      record.status = "done";
      const result: KgBuildResult = { total, ok, failed };
      record.result = result;
      await save({ status: "done", result });
      log.info(`[KG] build done task_id=${record.taskId} ok=${ok} failed=${failed}`);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      log.error(`[KG] build failed task_id=${record.taskId}: ${error}`);
      record.status = "failed";
      record.error = error;
      await save({ status: "failed", error });
    }
  }

  /** Background cloud run: per-document concurrency + failure isolation.
   * Mirrors runVideo, but the per-item step is processCloudDoc (app-kg owns
   * the delete-before-write inside LinkCloudDocAppearances). Never throws. */
  private async runCloud(record: KgBuildRecord, targets: CloudDocBuildTarget[]): Promise<void> {
    const save = async (patch: Partial<KgBuildRecord>): Promise<void> => {
      await this.deps.builds
        .save({ ...record, ...patch, updatedAt: Date.now() })
        .catch((err) => log.error(`[KG] failed to persist build state: ${err instanceof Error ? err.message : err}`));
    };
    try {
      const total = targets.length;
      let ok = 0;
      let failed = 0;
      let skipped = 0;
      const sem = new Semaphore(Math.max(config.kg.concurrency, 1));

      await Promise.all(
        targets.map((target) =>
          sem.acquire(async () => {
            const stepName = `extract:cloud:${target.uploadUuid}`;
            try {
              const outcome = await this.processCloudDoc(record.uid, target);
              if (outcome.skipped) skipped += 1;
              ok += 1;
            } catch (err) {
              failed += 1;
              log.error(
                `[KG] cloud doc failed upload_uuid=${target.uploadUuid}: ${err instanceof Error ? err.message : err}`,
              );
            } finally {
              const done = ok + failed;
              const progress = Math.floor((done * 100) / total);
              record.progress = progress;
              record.currentStep = stepName;
              record.steps = [...record.steps, { name: stepName, status: "done", progress, at: Date.now() }];
              await save({ progress, currentStep: stepName, steps: record.steps });
            }
          }),
        ),
      );

      record.status = "done";
      const result: KgBuildResult = {
        total,
        ok,
        failed,
        ...(skipped > 0 ? { message: `跳过未变更文档 ${skipped} 篇` } : {}),
      };
      record.result = result;
      await save({ status: "done", result });
      log.info(`[KG] cloud build done task_id=${record.taskId} ok=${ok} failed=${failed} skipped=${skipped}`);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      log.error(`[KG] cloud build failed task_id=${record.taskId}: ${error}`);
      record.status = "failed";
      record.error = error;
      await save({ status: "failed", error });
    }
  }

  /** Per-document idempotent pipeline: skip unchanged (content hash) → read
   * text → extract → entities → link evidence (app-kg delete-before-write) →
   * relations → entity vectors (best-effort) → done. Throws on failure after
   * recording `failed`; the batch keeps going. */
  async processCloudDoc(
    uid: string,
    target: CloudDocBuildTarget,
  ): Promise<{ entities: number; relations: number; droppedRelations: number; skipped: boolean }> {
    const skippedResult = { entities: 0, relations: 0, droppedRelations: 0, skipped: true };
    // Listing path: the content hash is already known → skip before fetching text.
    if (target.contentHash && (await this.isCloudDocFresh(uid, target.uploadUuid, target.contentHash))) {
      return skippedResult;
    }

    const cloud = this.deps.cloudSources;
    if (!cloud) throw new Error("云盘文档服务未配置");
    const doc = target.preloaded ?? (await cloud.getDocument(uid, target.uploadUuid));
    const text = doc?.text ?? "";
    const title = doc?.title || target.title || target.uploadUuid;
    const contentHash = doc?.contentHash || target.contentHash || "";
    if (contentHash && (await this.isCloudDocFresh(uid, target.uploadUuid, contentHash))) {
      return skippedResult;
    }
    if (!text) {
      // No parsed body → failed (retryable: only done+same-hash records skip).
      const error = `云盘文档无可用正文: upload_uuid=${target.uploadUuid}`;
      await this.deps.docs
        .save({ uid, uploadUuid: target.uploadUuid, title, contentHash, status: "failed", error, updatedAt: Date.now() })
        .catch((saveErr) =>
          log.error(`[KG] failed to persist cloud doc status: ${saveErr instanceof Error ? saveErr.message : saveErr}`),
        );
      throw new Error(error);
    }

    const now = Date.now();
    await this.deps.docs.save({
      uid,
      uploadUuid: target.uploadUuid,
      title,
      contentHash,
      status: "processing",
      updatedAt: now,
    });

    try {
      const raw = await this.deps.extractor.extract(text, title, "document");
      const resolved = resolveExtraction(raw);
      if (resolved.entities.length === 0) {
        log.info(`[KG] no entities extracted upload_uuid=${target.uploadUuid}`);
      }

      if (resolved.entities.length > 0) {
        await this.deps.graph.upsertEntities(resolved.entities);
      }
      // Always link (even with an empty list): app-kg deletes this document's
      // stale evidence first, so a re-extraction that found nothing clears it.
      await this.deps.graph.linkCloudDocAppearances({
        uid,
        uploadUuid: target.uploadUuid,
        title,
        contentHash,
        appearances: resolved.entities.map((ent) => ({ eid: ent.eid, quote: ent.quote })),
      });
      if (resolved.relations.length > 0) {
        await this.deps.graph.upsertRelations(resolved.relations);
      }

      if (resolved.entities.length > 0 && this.deps.index && this.deps.index.available) {
        try {
          await this.deps.index.upsert(resolved.entities, this.deps.embeddings);
        } catch (err) {
          log.warn(`[KG] entity index upsert failed: ${err instanceof Error ? err.message : err}`);
        }
      }

      await this.deps.docs.save({
        uid,
        uploadUuid: target.uploadUuid,
        title,
        contentHash,
        status: "done",
        entityCount: resolved.entities.length,
        relationCount: resolved.relations.length,
        updatedAt: Date.now(),
      });

      log.info(
        `[KG] cloud doc done upload_uuid=${target.uploadUuid} entities=${resolved.entities.length} relations=${resolved.relations.length}`,
      );
      return {
        entities: resolved.entities.length,
        relations: resolved.relations.length,
        droppedRelations: resolved.droppedRelations,
        skipped: false,
      };
    } catch (err) {
      await this.deps.docs
        .save({
          uid,
          uploadUuid: target.uploadUuid,
          title,
          contentHash,
          status: "failed",
          error: err instanceof Error ? err.message : String(err),
          updatedAt: Date.now(),
        })
        .catch((saveErr) =>
          log.error(`[KG] failed to persist cloud doc status: ${saveErr instanceof Error ? saveErr.message : saveErr}`),
        );
      throw err;
    }
  }

  /** done + same content hash → nothing to redo (no LLM call, no graph write). */
  private async isCloudDocFresh(uid: string, uploadUuid: string, contentHash: string): Promise<boolean> {
    if (!contentHash) return false;
    try {
      const existing = await this.deps.docs.get(uid, uploadUuid);
      return existing?.status === "done" && existing.contentHash === contentHash;
    } catch (err) {
      log.warn(`[KG] cloud doc ledger lookup failed upload_uuid=${uploadUuid}: ${err instanceof Error ? err.message : err}`);
      return false;
    }
  }

  /** Per-page idempotent pipeline (process_page Phase 1–7). Throws on
   * failure after marking the page failed — the batch keeps going. */
  async processPage(
    bvid: string,
    cid: number,
    pageIndex: number,
    pageTitleArg: string | undefined,
    expectedVersion: number | undefined,
  ): Promise<{ entities: number; relations: number; droppedRelations: number }> {
    // Phase 1: idempotency check + mark processing
    const begin = await this.deps.graph.beginPage(bvid, cid, expectedVersion);
    if (!begin.found) throw new Error(`Video not found: bvid=${bvid}, cid=${cid}`);
    if (!begin.asrDone) throw new Error(`ASR not done yet: bvid=${bvid}, cid=${cid}`);
    if (begin.skip) return { entities: 0, relations: 0, droppedRelations: 0 };

    try {
      // Phase 2: read transcript
      const doc = await this.deps.sources.getLatest(bvid, cid);
      const text = doc?.content ?? "";
      if (!text) throw new Error(`no ASR content in MongoDB: bvid=${bvid}, cid=${cid}`);
      const title = pageTitleArg || begin.pageTitle || `P${pageIndex + 1}`;

      // Phase 3: delete-before-write
      await this.deps.graph.deletePageEvidence(bvid, pageIndex);

      // Phase 4: extract + validate
      const raw = await this.deps.extractor.extract(text, title);
      const resolved = resolveExtraction(raw);
      if (resolved.entities.length === 0) {
        log.info(`[KG] no entities extracted bvid=${bvid} p${pageIndex}`);
      }

      // Phase 5: graph writes
      if (resolved.entities.length > 0) {
        await this.deps.graph.upsertEntities(resolved.entities);
        await this.deps.graph.linkAppearances(
          bvid,
          pageIndex,
          resolved.entities.map((ent) => ({ eid: ent.eid, quote: ent.quote })),
        );
      }
      if (resolved.relations.length > 0) {
        await this.deps.graph.upsertRelations(resolved.relations);
      }

      // Phase 6: entity vectors (best-effort; Milvus failure does not roll back the graph)
      if (resolved.entities.length > 0 && this.deps.index && this.deps.index.available) {
        try {
          await this.deps.index.upsert(resolved.entities, this.deps.embeddings);
        } catch (err) {
          log.warn(`[KG] entity index upsert failed: ${err instanceof Error ? err.message : err}`);
        }
      }

      // Phase 7: confirm done
      await this.deps.graph.markPageDone(bvid, cid, begin.contentVersion);

      log.info(`[KG] page done bvid=${bvid} p${pageIndex} entities=${resolved.entities.length} relations=${resolved.relations.length}`);
      return {
        entities: resolved.entities.length,
        relations: resolved.relations.length,
        droppedRelations: resolved.droppedRelations,
      };
    } catch (err) {
      // failure path: mark failed (retryable) — does not affect other pages
      try {
        await this.deps.graph.markPageFailed(bvid, cid);
      } catch (dbErr) {
        log.error(`[KG] failed to mark failed status: ${dbErr instanceof Error ? dbErr.message : dbErr}`);
      }
      throw err;
    }
  }

  /** Cascade-delete a video's graph data (best-effort companion of KB deletion). */
  async deleteVideoData(bvid: string): Promise<void> {
    await this.deps.graph.deleteVideo(bvid);
  }

  /** Graph stats: Neo4j counts (video + cloud-doc knowledge points) +
   * entity-vector count + pending pages. */
  async stats(): Promise<{
    available: boolean;
    graph: {
      entities: number;
      relations: number;
      evidence: number;
      videos: number;
      cloudDocs: number;
      cloudEvidence: number;
    };
    entityVectors: number;
    pendingPages: number;
  }> {
    const emptyGraph = {
      entities: 0,
      relations: 0,
      evidence: 0,
      videos: 0,
      cloudDocs: 0,
      cloudEvidence: 0,
    };
    const empty = {
      available: false,
      graph: emptyGraph,
      entityVectors: 0,
      pendingPages: 0,
    };
    if (!(await this.isAvailable())) return empty;
    try {
      const graph = await this.deps.graph.stats();
      let entityVectors = 0;
      if (this.deps.index?.available) {
        entityVectors = await this.deps.index.count().catch(() => 0);
      }
      return {
        available: true,
        graph: {
          entities: graph.entities,
          relations: graph.relations,
          evidence: graph.evidence,
          videos: graph.videos,
          cloudDocs: graph.cloudDocs,
          cloudEvidence: graph.cloudEvidence,
        },
        entityVectors,
        pendingPages: graph.pendingPages,
      };
    } catch (err) {
      log.warn(`[KG] stats failed: ${err instanceof Error ? err.message : err}`);
      return { ...empty, available: true };
    }
  }

  /** Visualization subgraph: overview (top entities + internal edges) or
   * BFS expansion from a center entity. Port of service.subgraph. */
  async subgraph(centerEid?: string, depth = 2, maxNodes = 80): Promise<SubgraphResult> {
    if (!(await this.isAvailable())) {
      return { available: false, center: null, nodes: [], edges: [] };
    }
    if (centerEid) return this.subgraphCentered(centerEid, depth, maxNodes);
    return this.subgraphOverview(maxNodes);
  }

  private async subgraphOverview(maxNodes: number): Promise<SubgraphResult> {
    const tops = await this.deps.graph.topEntities(maxNodes);
    if (tops.length === 0) return { available: true, center: null, nodes: [], edges: [] };
    const eids = tops.map((t) => t.eid);
    const rows = await this.deps.graph.edgesAmong(eids);
    const nodes: SubgraphNode[] = tops.map((t) => ({
      eid: t.eid,
      name: t.name,
      type: t.type || "other",
      description: t.description || "",
      degree: 0,
    }));
    const edges: SubgraphEdge[] = rows.map((r) => ({ src: r.srcEid, dst: r.dstEid, relType: r.relType || "关联" }));
    return finalizeSubgraph(null, nodes, edges);
  }

  private async subgraphCentered(centerEid: string, depth: number, maxNodes: number): Promise<SubgraphResult> {
    const base = await this.deps.graph.entitiesByEids([centerEid]);
    if (base.length === 0) return { available: true, center: null, nodes: [], edges: [] };

    const nodeInfo = new Map<string, SubgraphNode>([
      [
        centerEid,
        {
          eid: centerEid,
          name: base[0].name || "",
          type: base[0].type || "other",
          description: base[0].description || "",
          degree: 0,
        },
      ],
    ]);
    const edgeSet = new Set<string>();
    const visited = new Set([centerEid]);
    let frontier = [centerEid];

    for (let d = 0; d < Math.max(depth, 0); d += 1) {
      if (frontier.length === 0 || visited.size >= maxNodes) break;
      const rows = await this.deps.graph.neighbors(frontier, [...visited], maxNodes);
      const next: string[] = [];
      for (const r of rows) {
        const relType = r.relType || "关联";
        edgeSet.add([...[r.fromEid, r.eid].sort()].join("|") + `|${relType}`);
        if (!visited.has(r.eid) && visited.size < maxNodes) {
          visited.add(r.eid);
          nodeInfo.set(r.eid, {
            eid: r.eid,
            name: r.name || "",
            type: r.type || "other",
            description: r.description || "",
            degree: 0,
          });
          next.push(r.eid);
        }
      }
      frontier = next;
    }

    const edges: SubgraphEdge[] = [...edgeSet].map((key) => {
      const [a, b, relType] = key.split("|");
      return { src: a, dst: b, relType };
    });
    return finalizeSubgraph(centerEid, [...nodeInfo.values()], edges);
  }
}

/** Overwrite node degrees with in-subgraph connection counts (frontend node
 * sizing) and sort by degree desc. */
function finalizeSubgraph(
  center: string | null,
  nodes: SubgraphNode[],
  edges: SubgraphEdge[],
): SubgraphResult {
  const degree = new Map<string, number>();
  for (const e of edges) {
    degree.set(e.src, (degree.get(e.src) ?? 0) + 1);
    degree.set(e.dst, (degree.get(e.dst) ?? 0) + 1);
  }
  for (const n of nodes) n.degree = degree.get(n.eid) ?? 0;
  nodes.sort((a, b) => b.degree - a.degree);
  return { available: true, center, nodes, edges };
}

/** Counting semaphore for per-page concurrency (config.kg.concurrency). */
class Semaphore {
  private active = 0;
  private queue: (() => void)[] = [];

  constructor(private readonly limit: number) {}

  async acquire<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit) {
      await new Promise<void>((resolve) => this.queue.push(resolve));
    }
    this.active += 1;
    try {
      return await fn();
    } finally {
      this.active -= 1;
      this.queue.shift()?.();
    }
  }
}
