/**
 * Compatibility re-export: the M2M HTTP transport moved to the infra connection
 * layer (`src/infra/http.ts`). New code imports from `infra/http`; this file
 * stays so existing importers keep working.
 */

export type { InternalClientOptions } from "../infra/http.js";
export { InternalServiceClient } from "../infra/http.js";
