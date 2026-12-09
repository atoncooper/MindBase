import { afterEach, describe, expect, it, vi } from "vitest";
import { config } from "../../src/config/index.js";
import { createLiteratureClient, literatureEndpointsFromConfig } from "../../src/infra/literature.js";

/**
 * Offline tests for the literature connection factory: config → endpoint
 * settings mapping, and a client whose HTTP calls go to those injected
 * endpoints (the client itself never reads config).
 */

const saved = { ...config.academic.literature };

afterEach(() => {
  Object.assign(config.academic.literature, saved);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("infra/literature", () => {
  it("maps config.academic.literature to the injected endpoint settings", () => {
    expect(literatureEndpointsFromConfig()).toEqual({
      crossrefBaseUrl: config.academic.literature.crossrefBaseUrl,
      openalexBaseUrl: config.academic.literature.openalexBaseUrl,
      arxivBaseUrl: config.academic.literature.arxivBaseUrl,
      pubmedBaseUrl: config.academic.literature.pubmedBaseUrl,
      europePmcBaseUrl: config.academic.literature.europePmcBaseUrl,
      semanticScholarBaseUrl: config.academic.literature.semanticScholarBaseUrl,
      semanticScholarApiKey: config.academic.literature.semanticScholarApiKey,
      mailto: config.academic.literature.mailto,
      maxResults: config.academic.literature.maxResults,
      timeoutMs: config.academic.literature.timeoutMs,
    });
  });

  it("builds a client that uses the configured endpoint + polite-pool contact", async () => {
    config.academic.literature.crossrefBaseUrl = "http://crossref.factory.test/";
    config.academic.literature.mailto = "team@example.com";
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        calls.push(String(input));
        return new Response(JSON.stringify({ status: "ok", "message-type": "work-list", message: { items: [] } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );

    const client = createLiteratureClient();
    const hits = await client.search("infra-literature-wiring", { source: "crossref", limit: 3 });

    expect(hits).toEqual([]);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("http://crossref.factory.test/works?");
    expect(calls[0]).toContain("mailto=team%40example.com");
  });
});
