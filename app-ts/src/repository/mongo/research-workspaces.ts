import { type Collection } from "mongodb";
import { createLogger } from "../../logger.js";
import type { MongoConnection } from "../../infra/mongo.js";
import type { ResearchWorkspace, ResearchWorkspaceRepository } from "../research-workspaces.js";

const log = createLogger("MONGO");

/** MongoDB workspace store (mind_base_ts.research_workspaces). */
export class MongoResearchWorkspaceRepository implements ResearchWorkspaceRepository {
  private constructor(private readonly workspaces: Collection<ResearchWorkspace>) {}

  /**
   * Binds the injected Mongo connection and creates the workspace indexes.
   */
  static async connect(conn: MongoConnection): Promise<MongoResearchWorkspaceRepository> {
    const workspaces = conn.db.collection<ResearchWorkspace>("research_workspaces");
    try {
      await workspaces.createIndex({ workspaceId: 1 }, { unique: true });
      await workspaces.createIndex({ uid: 1, updatedAt: -1 });
      await workspaces.createIndex({ uid: 1, "projects.projectId": 1 });
    } catch (err) {
      log.warn("[WORKSPACE] Mongo research_workspaces index creation failed (queries stay correct): " + (err instanceof Error ? err.message : err));
    }
    return new MongoResearchWorkspaceRepository(workspaces);
  }

  async create(workspace: ResearchWorkspace): Promise<void> {
    await this.workspaces.insertOne({ ...workspace });
  }

  async get(workspaceId: string): Promise<ResearchWorkspace | undefined> {
    return (await this.workspaces.findOne({ workspaceId })) ?? undefined;
  }

  async getByProject(uid: string, projectId: string): Promise<ResearchWorkspace | undefined> {
    return (await this.workspaces.findOne({ uid, "projects.projectId": projectId })) ?? undefined;
  }

  async listByUid(uid: string): Promise<ResearchWorkspace[]> {
    return this.workspaces.find({ uid }).sort({ updatedAt: -1 }).toArray();
  }

  async listAll(): Promise<ResearchWorkspace[]> {
    return this.workspaces.find({}).toArray();
  }

  async save(workspace: ResearchWorkspace): Promise<void> {
    await this.workspaces.updateOne({ workspaceId: workspace.workspaceId }, { $set: workspace }, { upsert: true });
  }

  /**
   * Pulls the project's folder mapping out of its workspace and deletes the
   * workspace row when no projects remain. Cloud-drive files are untouched.
   * Returns the number of project mappings removed.
   */
  async removeByProject(uid: string, projectId: string): Promise<number> {
    const affected = await this.workspaces.find({ uid, "projects.projectId": projectId }).toArray();
    if (affected.length === 0) return 0;
    let removed = 0;
    const emptied: string[] = [];
    for (const workspace of affected) {
      const count = workspace.projects.filter((project) => project.projectId === projectId).length;
      if (count === 0) continue;
      removed += count;
      if (workspace.projects.length === count) emptied.push(workspace.workspaceId);
    }
    await this.workspaces.updateMany(
      { uid, "projects.projectId": projectId },
      { $pull: { projects: { projectId } }, $set: { updatedAt: Date.now() } },
    );
    if (emptied.length > 0) await this.workspaces.deleteMany({ uid, workspaceId: { $in: emptied } });
    return removed;
  }
}
