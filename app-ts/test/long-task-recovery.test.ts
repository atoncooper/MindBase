import { describe, it, expect, afterEach } from "vitest";
import { VideoVectorizerService, VecError } from "../src/services/video-vectorizer.js";
import { VectorRecoveryService } from "../src/services/vector-recovery.js";
import { KgRecoveryService } from "../src/services/kg-recovery.js";
import { KgService } from "../src/kg/service.js";
import type { KgExtractor } from "../src/kg/extractor.js";
import type { KgGraphRepository } from "../src/repository/kg-graph.js";
import type { KgSourceStore } from "../src/repository/kg-sources.js";
import type { KgCloudSourceStore } from "../src/repository/kg-cloud-sources.js";
import type { EmbeddingsClient } from "../src/llm/embeddings.js";
import { MemoryVectorTaskStore } from "../src/repository/memory/vector-tasks.js";
import { MemoryKgBuildStore } from "../src/repository/memory/kg-builds.js";
import { MemoryKgDocStore } from "../src/repository/memory/kg-docs.js";
import type { VecPageRecord, VecTaskRecord } from "../src/repository/vector-tasks.js";
import { config } from "../src/config/index.js";
import type { KgBuildRecord } from "../src/kg/types.js";

/**
 * T5b — 长任务自愈（向量化 / KG 构建）:
 *  - stale processing tasks/pages are reset and re-enqueued (idempotent);
 *  - a failed bili:page_ready leaves a retryable vec_task record;
 *  - boot sweeps revive pending work (restart / lost event);
 *  - the retry endpoint resets only failed pages and enforces ownership;
 *  - kg_builds left processing no longer blocks the user forever.
 */

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitFor<T>(fn: () => Promise<T | undefined | false>, timeoutMs = 3000): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = await fn();
    if (value) return value;
    await sleep(10);
  }
  throw new Error("waitFor timeout");
}

// ---------- vectorizer harness ----------

interface VecHarness {
  vectorizer: VideoVectorizerService;
  tasks: MemoryVectorTaskStore;
  added: string[];
}

function makeVectorizer(opts: { content?: string; sourceDelayMs?: number; missingContent?: boolean } = {}): VecHarness {
  const added: string[] = [];
  const tasks = new MemoryVectorTaskStore();
  const content = opts.content ?? "x".repeat(120);
  const sources = {
    getLatest: async (bvid: string, cid: number) => {
      if (opts.sourceDelayMs) await sleep(opts.sourceDelayMs);
      void bvid;
      void cid;
      if (opts.missingContent) return undefined;
      return { content, pageTitle: "P1" };
    },
    close: async () => {},
  };
  const rag = {
    addVideoContent: async (video: { bvid: string }) => {
      added.push(video.bvid);
      return 4;
    },
    deletePageVectors: async () => {},
    deleteVideo: async () => {},
  };
  const asr = { ensureAsr: async () => {} };
  const vectorizer = new VideoVectorizerService({ rag, sources, tasks, asr });
  return { vectorizer, tasks, added };
}

function oldTask(overrides: Partial<VecTaskRecord> = {}): VecTaskRecord {
  const age = Date.now() - 60 * 60_000;
  return {
    taskId: "task-stale",
    uid: "7",
    bvid: "BV1",
    cid: 11,
    pageIndex: 0,
    pageTitle: "P1",
    status: "processing",
    progress: 10,
    steps: [],
    createdAt: age,
    updatedAt: age,
    ...overrides,
  };
}

function oldPage(overrides: Partial<VecPageRecord> = {}): VecPageRecord {
  const age = Date.now() - 60 * 60_000;
  return {
    bvid: "BV1",
    cid: 11,
    pageIndex: 0,
    pageTitle: "P1",
    status: "processing",
    chunkCount: 0,
    updatedAt: age,
    ...overrides,
  };
}

describe("VideoVectorizerService.recoverStale", () => {
  it("revives a stale processing task/page and resumes the SAME task id", async () => {
    const { vectorizer, tasks, added } = makeVectorizer();
    await tasks.upsertPage(oldPage());
    await tasks.saveTask(oldTask());

    const report = await vectorizer.recoverStale({ staleMs: 30 * 60_000, limit: 10 });
    expect(report.resumed).toBe(1);
    expect(report.failed).toBe(0);

    await waitFor(async () => (await tasks.getPage("BV1", 11))?.status === "done");
    expect(added).toEqual(["BV1"]);
    const task = await tasks.getTask("task-stale");
    expect(task?.status).toBe("done");
    expect(task?.attempts).toBe(1); // same record, one recovery attempt
  });

  it("boot sweep revives a recent pending task left by a failed event", async () => {
    const { vectorizer, tasks, added } = makeVectorizer();
    const persisted = await vectorizer.recordFailedEvent({
      uid: "7",
      bvid: "BV1",
      cid: 11,
      error: "mongo hiccup",
    });
    expect(persisted.deduped).toBe(false);
    const page = await tasks.getPage("BV1", 11);
    expect(page?.status).toBe("pending");
    expect(page?.error).toContain("事件处理失败");

    // a duplicate delivery does not create a second retry task
    const again = await vectorizer.recordFailedEvent({ uid: "7", bvid: "BV1", cid: 11, error: "dup" });
    expect(again.deduped).toBe(true);
    expect(again.task_id).toBe(persisted.task_id);

    const report = await vectorizer.recoverStale({ staleMs: 30 * 60_000, limit: 10, includePending: true });
    expect(report.resumed).toBe(1);
    await waitFor(async () => (await tasks.getPage("BV1", 11))?.status === "done");
    expect(added).toEqual(["BV1"]);
  });

  it("caps recovery attempts and fails the task permanently", async () => {
    const { vectorizer, tasks, added } = makeVectorizer();
    await tasks.upsertPage(oldPage({ status: "pending" }));
    await tasks.saveTask(oldTask({ status: "pending", attempts: 3 }));

    const report = await vectorizer.recoverStale({ staleMs: 0, limit: 10, includePending: true, maxAttempts: 3 });
    expect(report.failed).toBe(1);
    expect(report.resumed).toBe(0);
    const task = await tasks.getTask("task-stale");
    expect(task?.status).toBe("failed");
    expect(task?.error).toContain("恢复重试次数用尽");
    const page = await tasks.getPage("BV1", 11);
    expect(page?.status).toBe("failed");
    expect(added).toEqual([]); // never executed
  });

  it("fails a stale processing page that has no resumable task row", async () => {
    const { vectorizer, tasks } = makeVectorizer();
    await tasks.upsertPage(oldPage()); // no task record at all

    const report = await vectorizer.recoverStale({ staleMs: 30 * 60_000, limit: 10 });
    expect(report.stalePages).toBe(1);
    const page = await tasks.getPage("BV1", 11);
    expect(page?.status).toBe("failed");
    expect(page?.error).toContain("请重试");
  });

  it("keeps retrying a recovered task that fails again until maxAttempts", async () => {
    // the pipeline reads the cap from config (same knob the sweeper uses)
    const savedRecovery = structuredClone(config.vectorize.recovery);
    config.vectorize.recovery = { ...(savedRecovery ?? {}), maxAttempts: 2 };
    try {
      const { vectorizer, tasks } = makeVectorizer({ missingContent: true });
      await tasks.upsertPage(oldPage());
      await tasks.saveTask(oldTask());

      const first = await vectorizer.recoverStale({ staleMs: 0, limit: 10, includePending: true, maxAttempts: 2 });
      expect(first.resumed).toBe(1);
      // failed run of a recovered task → scheduled again (pending), not terminal
      await waitFor(async () => {
        const task = await tasks.getTask("task-stale");
        return task?.status === "pending" && task.attempts === 1 && (task.error ?? "").includes("no content");
      });

      const second = await vectorizer.recoverStale({ staleMs: 0, limit: 10, includePending: true, maxAttempts: 2 });
      expect(second.resumed).toBe(1);
      await waitFor(async () => (await tasks.getTask("task-stale"))?.status === "failed");
      expect((await tasks.getPage("BV1", 11))?.status).toBe("failed");
    } finally {
      config.vectorize.recovery = savedRecovery;
    }
  });

  it("does not double-enqueue a task that is already running in this process", async () => {
    const { vectorizer, tasks } = makeVectorizer({ sourceDelayMs: 80 });
    await tasks.upsertPage(oldPage());
    await tasks.saveTask(oldTask());

    const first = await vectorizer.recoverStale({ staleMs: 30 * 60_000, limit: 10, includePending: true });
    expect(first.resumed).toBe(1);
    const second = await vectorizer.recoverStale({ staleMs: 30 * 60_000, limit: 10, includePending: true });
    expect(second.resumed).toBe(0);
    expect(second.skipped).toBeGreaterThanOrEqual(1);
    await waitFor(async () => (await tasks.getPage("BV1", 11))?.status === "done");
  });
});

describe("VideoVectorizerService.retryPage", () => {
  async function seedFailed(h: VecHarness, uid = "7") {
    await h.tasks.upsertPage(oldPage({ status: "failed", error: "boom" }));
    await h.tasks.saveTask(oldTask({ uid, status: "failed", error: "boom" }));
  }

  it("creates a fresh task for a failed page and runs it to done", async () => {
    const h = makeVectorizer();
    await seedFailed(h);
    const result = await h.vectorizer.retryPage("7", "BV1", 11);
    expect(result.task_id).not.toBe("task-stale");
    await waitFor(async () => (await h.tasks.getPage("BV1", 11))?.status === "done");
    expect(h.added).toEqual(["BV1"]);
  });

  it("lets a user retry a pending event-failure page immediately", async () => {
    const h = makeVectorizer();
    await h.vectorizer.recordFailedEvent({ uid: "7", bvid: "BV1", cid: 11, error: "transient" });
    const result = await h.vectorizer.retryPage("7", "BV1", 11);
    expect(result.task_id).toBeTruthy();
    await waitFor(async () => (await h.tasks.getPage("BV1", 11))?.status === "done");
    expect(h.added).toEqual(["BV1"]);
  });

  it("rejects foreign ownership (403) and non-failed pages (409/404)", async () => {
    const h = makeVectorizer();
    await seedFailed(h, "99");
    await expect(h.vectorizer.retryPage("7", "BV1", 11)).rejects.toMatchObject({ status: 403 });

    const h2 = makeVectorizer();
    await h2.tasks.upsertPage(oldPage({ status: "done", chunkCount: 2 }));
    await expect(h2.vectorizer.retryPage("7", "BV1", 11)).rejects.toBeInstanceOf(VecError);
    await expect(h2.vectorizer.retryPage("7", "BV404", 1)).rejects.toMatchObject({ status: 404 });
  });
});

describe("VectorRecoveryService (boot sweep + ticker)", () => {
  it("runs the boot sweep on start() and stops cleanly", async () => {
    const h = makeVectorizer();
    await h.tasks.upsertPage(oldPage());
    await h.tasks.saveTask(oldTask());
    const service = new VectorRecoveryService(h.vectorizer, { intervalMs: 0, staleMs: 30 * 60_000, limit: 5 });
    try {
      await service.start();
      await waitFor(async () => (await h.tasks.getPage("BV1", 11))?.status === "done");
      expect(h.added).toEqual(["BV1"]);
    } finally {
      service.stop();
    }
  });
});

// ---------- KG build recovery harness ----------

interface KgHarness {
  kg: KgService;
  builds: MemoryKgBuildStore;
  docs: MemoryKgDocStore;
  scopeCalls: Array<{ uid: string; folderIds: number[] }>;
  cloudAppearanceCalls: number;
}

function makeKg(opts: { bvids?: string[]; cloudDoc?: { text: string; title: string; contentHash: string } } = {}): KgHarness {
  const builds = new MemoryKgBuildStore();
  const docs = new MemoryKgDocStore();
  const scopeCalls: Array<{ uid: string; folderIds: number[] }> = [];
  let cloudAppearanceCalls = 0;
  const graph = {
    resolveScope: async (uid: string, folderIds: number[]) => {
      scopeCalls.push({ uid, folderIds });
      return opts.bvids ?? ["BV1"];
    },
    selectPendingPages: async () => [],
    stats: async () => ({}),
    upsertEntities: async () => {},
    linkCloudDocAppearances: async () => {
      cloudAppearanceCalls += 1;
    },
    upsertRelations: async () => {},
  } as unknown as KgGraphRepository;
  const sources: KgSourceStore = { getLatest: async () => undefined, close: async () => {} };
  const cloudSources = opts.cloudDoc
    ? ({
        listDocuments: async () => ({ items: [], nextCursor: null }),
        getDocument: async () => ({
          uploadUuid: "u1",
          title: opts.cloudDoc!.title,
          contentHash: opts.cloudDoc!.contentHash,
          sizeChars: opts.cloudDoc!.text.length,
          text: opts.cloudDoc!.text,
        }),
        close: async () => {},
      } as unknown as KgCloudSourceStore)
    : null;
  const extractor = {
    extract: async () => ({ entities: [], relations: [] }),
  } as unknown as KgExtractor;
  const embeddings = {} as unknown as EmbeddingsClient;
  const kg = new KgService({
    graph,
    extractor,
    sources,
    cloudSources,
    docs,
    builds,
    index: null,
    embeddings,
  });
  return { kg, builds, docs, scopeCalls, get cloudAppearanceCalls() { return cloudAppearanceCalls; } } as KgHarness;
}

function staleBuild(overrides: Partial<KgBuildRecord> = {}): KgBuildRecord {
  const age = Date.now() - 60 * 60_000;
  return {
    taskId: "kg-stale",
    uid: "7",
    source: "bilibili",
    folderIds: [5],
    bvidCount: 1,
    status: "processing",
    progress: 40,
    currentStep: "extract:BV1:p0",
    steps: [],
    createdAt: age,
    updatedAt: age,
    ...overrides,
  };
}

describe("KgService.recoverStaleBuilds", () => {
  it("revives a stale video build against the persisted folder scope", async () => {
    const h = makeKg({ bvids: ["BV1"] });
    await h.builds.save(staleBuild());

    const report = await h.kg.recoverStaleBuilds({ staleMs: 30 * 60_000, limit: 5, maxAttempts: 2 });
    expect(report.resumed).toBe(1);
    expect(h.scopeCalls[0]).toEqual({ uid: "7", folderIds: [5] }); // original scope re-resolved
    const done = await waitFor(async () => {
      const rec = await h.builds.get("kg-stale", "7");
      return rec?.status === "done" ? rec : undefined;
    });
    expect(done.attempts).toBe(1);
    expect(done.result?.total).toBe(0);
  });

  it("resumes a stale cloud build against its persisted upload_uuids", async () => {
    const h = makeKg({ cloudDoc: { text: "cloud body", title: "t", contentHash: "h1" } });
    await h.builds.save(
      staleBuild({ source: "cloud", folderIds: [], bvidCount: 0, docCount: 1, uploadUuids: ["u1"] }),
    );

    const report = await h.kg.recoverStaleBuilds({ staleMs: 30 * 60_000, limit: 5, maxAttempts: 2 });
    expect(report.resumed).toBe(1);
    await waitFor(async () => (await h.builds.get("kg-stale", "7"))?.status === "done");
    expect(h.cloudAppearanceCalls).toBe(1);
    expect((await h.docs.get("7", "u1"))?.status).toBe("done");
  });

  it("caps recovery attempts and fails the build (unblocking the single-active guard)", async () => {
    const h = makeKg();
    await h.builds.save(staleBuild({ attempts: 2 }));

    const report = await h.kg.recoverStaleBuilds({ staleMs: 30 * 60_000, limit: 5, maxAttempts: 2 });
    expect(report.failed).toBe(1);
    expect(report.resumed).toBe(0);
    const rec = await h.builds.get("kg-stale", "7");
    expect(rec?.status).toBe("failed");
    expect(rec?.error).toContain("恢复重试次数用尽");
    // no longer active → the user can start a new build
    expect(await h.builds.findActive("7")).toBeUndefined();
  });

  it("marks the build failed when the original scope is gone", async () => {
    const h = makeKg({ bvids: [] });
    await h.builds.save(staleBuild());
    const report = await h.kg.recoverStaleBuilds({ staleMs: 30 * 60_000, limit: 5, maxAttempts: 2 });
    expect(report.failed).toBe(1);
    const rec = await h.builds.get("kg-stale", "7");
    expect(rec?.status).toBe("failed");
    expect(rec?.error).toContain("没有可恢复的视频");
  });
});

describe("KgRecoveryService (boot sweep + ticker)", () => {
  it("runs one sweep on start()", async () => {
    const h = makeKg();
    await h.builds.save(staleBuild());
    const service = new KgRecoveryService(h.kg, { intervalMs: 0, staleMs: 30 * 60_000, limit: 5 });
    try {
      await service.start();
      await waitFor(async () => (await h.builds.get("kg-stale", "7"))?.status === "done");
    } finally {
      service.stop();
    }
  });
});
