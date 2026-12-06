import { type Collection } from "mongodb";
import { createLogger } from "../../logger.js";
import type { MongoConnection } from "../../infra/mongo.js";
import type { ResearchExperiment, ResearchExperimentRepository } from "../research-experiments.js";

const log = createLogger("MONGO");

/** MongoDB research experiment store (mind_base_ts.research_experiments). */
export class MongoResearchExperimentRepository implements ResearchExperimentRepository {
  private constructor(private readonly runs: Collection<ResearchExperiment>) {}

  /**
   * Binds the injected Mongo connection and creates the experiment indexes.
   */
  static async connect(conn: MongoConnection): Promise<MongoResearchExperimentRepository> {
    const runs = conn.db.collection<ResearchExperiment>("research_experiments");
    try {
      await runs.createIndex({ id: 1 }, { unique: true });
      await runs.createIndex({ uid: 1, projectId: 1, createdAt: -1 });
      await runs.createIndex({ status: 1, createdAt: 1 });
    } catch (err) {
      log.warn("[EXPERIMENT] Mongo research_experiments index creation failed (queries stay correct): " + (err instanceof Error ? err.message : err));
    }
    return new MongoResearchExperimentRepository(runs);
  }

  async create(exp: ResearchExperiment): Promise<void> {
    await this.runs.insertOne({ ...exp });
  }

  async get(id: string): Promise<ResearchExperiment | undefined> {
    return (await this.runs.findOne({ id })) ?? undefined;
  }

  async listByUid(uid: string, projectId?: string, limit = 20): Promise<ResearchExperiment[]> {
    return this.runs
      .find(projectId ? { uid, projectId } : { uid })
      .sort({ createdAt: -1 })
      .limit(Math.min(Math.max(limit, 1), 100))
      .toArray();
  }

  async listUnfinished(): Promise<ResearchExperiment[]> {
    return this.runs.find({ status: { $in: ["queued", "running"] } }).toArray();
  }

  async save(exp: ResearchExperiment): Promise<void> {
    await this.runs.updateOne({ id: exp.id }, { $set: exp }, { upsert: true });
  }

  async removeByProject(uid: string, projectId: string): Promise<number> {
    const result = await this.runs.deleteMany({ uid, projectId });
    return result.deletedCount;
  }
}
