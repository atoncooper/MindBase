import { config } from "../config/index.js";
import {
  createLiteratureClientWithEndpoints,
  type LiteratureClient,
  type LiteratureClientDeps,
  type LiteratureEndpoints,
} from "../clients/literature-client.js";

/**
 * Literature search client wiring (infra connection layer).
 *
 * This is the ONLY place that reads `config.academic.literature`. The client
 * itself (`src/clients/literature-client.ts`) takes every endpoint / contact /
 * cap / deadline as an injected `LiteratureEndpoints` value, so unit tests stay
 * offline and a deployment shape never leaks into the HTTP implementation.
 *
 * Consumers (academic tools / services) receive the built `LiteratureClient`
 * from the composition root — they never construct it from config.
 */

/** Map the config section to the client's injected endpoint settings. */
export function literatureEndpointsFromConfig(
  literature: typeof config.academic.literature = config.academic.literature,
): LiteratureEndpoints {
  return {
    crossrefBaseUrl: literature.crossrefBaseUrl,
    openalexBaseUrl: literature.openalexBaseUrl,
    arxivBaseUrl: literature.arxivBaseUrl,
    pubmedBaseUrl: literature.pubmedBaseUrl,
    europePmcBaseUrl: literature.europePmcBaseUrl,
    semanticScholarBaseUrl: literature.semanticScholarBaseUrl,
    semanticScholarApiKey: literature.semanticScholarApiKey,
    mailto: literature.mailto,
    maxResults: literature.maxResults,
    timeoutMs: literature.timeoutMs,
  };
}

/**
 * Build the live literature client from config.
 *
 * Test seams (`fetchImpl` / `timeoutMs` / `now`) stay injectable; production
 * calls it with no arguments from the composition root.
 */
export function createLiteratureClient(deps: LiteratureClientDeps = {}): LiteratureClient {
  return createLiteratureClientWithEndpoints(literatureEndpointsFromConfig(), deps);
}
