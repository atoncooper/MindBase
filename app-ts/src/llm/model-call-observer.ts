import { randomUUID } from "node:crypto";
import { wrapLanguageModel, type LanguageModelMiddleware } from "ai";
import { getRequestContext } from "../context/request-context.js";
import { createLogger } from "../logger.js";
import type { ModelCallRecord, UsageLedgerRepository } from "../repository/usage-ledger.js";

const log = createLogger("MODEL_USAGE");
let ledger: UsageLedgerRepository | undefined;

/** Installed at the composition root; calls remain best effort if storage fails. */
export function setModelCallLedger(value: UsageLedgerRepository | undefined): void { ledger = value; }

export function observeModel<T extends Parameters<typeof wrapLanguageModel>[0]["model"]>(
  model: T, purpose: string, source: ModelCallRecord["source"], explicitUid?: string,
): T {
  const middleware: LanguageModelMiddleware = {
    wrapGenerate: async ({ doGenerate, params, model: actual }) => {
      const call = begin(actual.modelId, purpose, source, explicitUid);
      if (source === "gateway") params.headers = { ...params.headers, "X-Request-Id": call.id };
      try {
        const result = await doGenerate();
        finish(call, result.finishReason === "error" ? "failed" : "succeeded", result.usage);
        return result;
      } catch (error) { finish(call, "failed"); throw error; }
    },
    wrapStream: async ({ doStream, params, model: actual }) => {
      const call = begin(actual.modelId, purpose, source, explicitUid);
      if (source === "gateway") params.headers = { ...params.headers, "X-Request-Id": call.id };
      try {
        const result = await doStream();
        const reader = result.stream.getReader();
        let done = false;
        return { ...result, stream: new ReadableStream({
          async pull(controller) {
            try {
              const next = await reader.read();
              if (next.done) { if (!done) finish(call, "incomplete"); controller.close(); return; }
              if (next.value.type === "finish") {
                done = true;
                finish(call, next.value.finishReason === "error" ? "failed" : "succeeded", next.value.usage);
              } else if (next.value.type === "error") {
                done = true; finish(call, "failed");
              }
              controller.enqueue(next.value);
            } catch (error) { if (!done) finish(call, "failed"); done = true; controller.error(error); }
          },
          async cancel(reason) { if (!done) finish(call, "incomplete"); done = true; await reader.cancel(reason); },
        }) };
      } catch (error) { finish(call, "failed"); throw error; }
    },
  };
  return wrapLanguageModel({ model, middleware }) as T;
}

function save(record: ModelCallRecord): void {
  void ledger?.recordModelCall?.(record).catch(error => log.warn(`[MODEL_USAGE] write failed: ${error instanceof Error ? error.message : String(error)}`));
}

function begin(model: string, purpose: string, source: ModelCallRecord["source"], uid?: string): ModelCallRecord {
  const ctx = getRequestContext();
  const record: ModelCallRecord = { id: randomUUID(), requestId: ctx?.requestId, uid: uid ?? ctx?.uid,
    turnId: ctx?.turnId, sessionId: ctx?.sessionId, assistantMessageId: ctx?.assistantMessageId, model, purpose, source, startedAt: Date.now(), status: "started" };
  save(record);
  return record;
}

function finish(record: ModelCallRecord, status: ModelCallRecord["status"], usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number }): void {
  save({ ...record, status, finishedAt: Date.now(), ...(usage?.inputTokens !== undefined ? { inputTokens: usage.inputTokens } : {}),
    ...(usage?.outputTokens !== undefined ? { outputTokens: usage.outputTokens } : {}),
    ...(usage?.totalTokens !== undefined ? { totalTokens: usage.totalTokens } : {}) });
}
