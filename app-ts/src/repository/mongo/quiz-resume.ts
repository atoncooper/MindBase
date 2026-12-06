import { type Db, type Collection } from "mongodb";
import { createLogger } from "../../logger.js";
import type { MongoConnection } from "../../infra/mongo.js";
import type { QuizResumePlan, QuizResumeStore } from "../quiz-resume.js";

const log = createLogger("MONGO");

interface ResumeDoc {
  _id: string;
  quizUuid: string;
  uid: string;
  mode: "free" | "wrong_answers";
  topic: string;
  style?: string;
  instructions?: string;
  questionCount: number;
  distribution: Record<string, number>;
  difficulty: string;
  createdAt: number;
}

function toPlan(doc: ResumeDoc): QuizResumePlan {
  return {
    quizUuid: doc.quizUuid,
    uid: doc.uid,
    mode: doc.mode,
    topic: doc.topic,
    style: doc.style,
    instructions: doc.instructions,
    questionCount: doc.questionCount,
    distribution: doc.distribution,
    difficulty: doc.difficulty,
    createdAt: doc.createdAt,
  };
}

/** Mongo 实现（app-ts 自有库 mind_base_ts 的 quiz_resume_plans 集合）。 */
export class MongoQuizResumeStore implements QuizResumeStore {
  private readonly plans: Collection<ResumeDoc>;

  private constructor(db: Db) {
    this.plans = db.collection<ResumeDoc>("quiz_resume_plans");
  }

  /**
   * Binds the injected Mongo connection and creates the resume index.
   */
  static async connect(conn: MongoConnection): Promise<MongoQuizResumeStore> {
    const store = new MongoQuizResumeStore(conn.db);
    try {
      await store.plans.createIndex({ uid: 1, quizUuid: 1 }, { unique: true });
    } catch (err) {
      log.warn(`[MONGO] quiz-resume index creation failed (queries stay correct): ${err instanceof Error ? err.message : err}`);
    }
    return store;
  }

  async save(plan: QuizResumePlan): Promise<void> {
    const doc: ResumeDoc = { _id: plan.uid + ":" + plan.quizUuid, ...plan };
    await this.plans.replaceOne({ _id: doc._id }, doc, { upsert: true });
  }

  async get(uid: string, quizUuid: string): Promise<QuizResumePlan | null> {
    const doc = await this.plans.findOne({ _id: uid + ":" + quizUuid });
    return doc ? toPlan(doc) : null;
  }

  async remove(uid: string, quizUuid: string): Promise<void> {
    await this.plans.deleteOne({ _id: uid + ":" + quizUuid });
  }
}
