/**
 * Compatibility re-export: the gateway model factory moved to the infra
 * connection layer (`src/infra/ai-gateway.ts`), which is the only place that
 * reads `config.aiGateway`. Existing importers of this module keep working.
 */

export type { LlmRequestOptions, GatewayModelOptions } from "../infra/ai-gateway.js";
export { createGatewayModel, defaultModelOptions, resolveAiGatewayConfig, isAiGatewayConfigured } from "../infra/ai-gateway.js";
