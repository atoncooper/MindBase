import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { getRequestContext } from "../../../context/request-context.js";
import {
  ACADEMIC_STAGES,
  type AcademicStage,
} from "../../../repository/academic.js";
import type { StageAdviceService } from "../../../services/research/stage-advice.js";

/**
 * AI stage advice endpoint.
 *
 * The workbench's "阶段建议" card is read-only: only this endpoint fills it.
 * POST /academic/projects/:projectId/stage-advice { stage }
 *   -> { projectId, stage, stageLabel, advice, generatedAt }
 */
export interface AcademicAdviceRouteDeps {
  advice: StageAdviceService;
}

export function registerAcademicAdviceRoutes(
  app: FastifyInstance,
  deps: AcademicAdviceRouteDeps,
): void {
  app.post(
    "/academic/projects/:projectId/stage-advice",
    async (req: FastifyRequest, reply: FastifyReply) => {
      const uid = getRequestContext()?.uid;
      if (typeof uid !== "string") return reply.status(401).send({ detail: "缺少用户身份（X-Uid）" });
      const { projectId } = req.params as { projectId: string };
      const body = (req.body ?? {}) as { stage?: unknown };
      const stage = typeof body.stage === "string" ? body.stage : "";
      if (!ACADEMIC_STAGES.includes(stage as AcademicStage)) {
        return reply.status(400).send({
          detail: "stage 必须是 " + ACADEMIC_STAGES.join(" / ") + " 之一",
        });
      }
      try {
        const result = await deps.advice.generate(uid, projectId, stage as AcademicStage);
        return result;
      } catch (err) {
        const status =
          typeof err === "object" && err !== null && typeof (err as { status?: unknown }).status === "number"
            ? (err as { status: number }).status
            : 500;
        const message = err instanceof Error ? err.message : "生成阶段建议失败";
        return reply.status(status).send({ detail: message });
      }
    },
  );
}
