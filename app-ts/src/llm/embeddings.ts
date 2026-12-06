/**
 * Compatibility re-export: the embedding client moved to the infra connection
 * layer (`src/infra/ai-gateway.ts`), which owns the `config.aiGateway` /
 * `config.embedding` reads. Existing importers of this module keep working.
 */

export type { EmbeddingsClient, EmbeddingsConfig } from "../infra/ai-gateway.js";
export { GatewayEmbeddings, resolveEmbeddingsConfig } from "../infra/ai-gateway.js";
