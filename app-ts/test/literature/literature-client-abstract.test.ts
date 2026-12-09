import { describe, expect, it } from "vitest";
import {
  createLiteratureClientWithEndpoints,
  type LiteratureEndpoints,
} from "../../src/clients/literature-client.js";

/**
 * DOI → abstract enrichment (plan/1.0.28): Crossref → OpenAlex → Europe PMC →
 * Semantic Scholar, with JATS/HTML cleaning, per-source failure isolation and a
 * null answer when every source misses. Fully offline: the transport is stubbed
 * and every upstream failure is simulated with a non-2xx / thrown fetch.
 */

const ENDPOINTS: LiteratureEndpoints = {
  crossrefBaseUrl: "https://crossref.test",
  openalexBaseUrl: "https://openalex.test",
  arxivBaseUrl: "https://arxiv.test",
  pubmedBaseUrl: "https://pubmed.test",
  europePmcBaseUrl: "https://europepmc.test",
  semanticScholarBaseUrl: "https://s2.test",
  semanticScholarApiKey: "",
  mailto: "",
  maxResults: 10,
  timeoutMs: 2000,
};

type Call = { url: string; init?: RequestInit };

function stubFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ url, init });
    return handler(url, init);
  }) as typeof fetch;
  return { impl, calls };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const DOI = "10.1000/AbC";
const NORMALIZED = "10.1000/abc";

/** Crossref "work found but no abstract" fixture (title is mandatory for the mapper). */
function crossrefNoAbstract() {
  return jsonResponse({ status: "ok", message: { DOI: NORMALIZED, title: ["A Paper"] } });
}

/** Crossref work with a JATS abstract. */
function crossrefWithAbstract(abstract: string) {
  return jsonResponse({ status: "ok", message: { DOI: NORMALIZED, title: ["A Paper"], abstract } });
}

describe("lookupWorkAbstract source priority and cleaning", () => {
  it("uses the Crossref abstract first and strips JATS markup/entities", async () => {
    const { impl, calls } = stubFetch((url) => {
      if (url.startsWith("https://crossref.test/works/")) {
        return crossrefWithAbstract(
          "<jats:p>We <jats:italic>study</jats:italic> graphs &amp; more.</jats:p>",
        );
      }
      throw new Error("unexpected source: " + url);
    });
    const client = createLiteratureClientWithEndpoints(ENDPOINTS, { fetchImpl: impl });

    const found = await client.lookupWorkAbstract(DOI);

    expect(found).toEqual({ abstract: "We study graphs & more.", source: "crossref" });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url.startsWith("https://crossref.test/works/")).toBe(true);
  });

  it("falls back to OpenAlex and rebuilds abstract_inverted_index in position order", async () => {
    const { impl, calls } = stubFetch((url) => {
      if (url.startsWith("https://crossref.test/works/")) return crossrefNoAbstract();
      if (url.startsWith("https://openalex.test/works/doi:")) {
        return jsonResponse({
          id: "https://openalex.org/W1",
          doi: "https://doi.org/" + NORMALIZED,
          // out of order + inline markup inside a token: sorted rebuild must win
          abstract_inverted_index: {
            "more.": [4],
            graphs: [2],
            "<i>study</i>": [1],
            We: [0],
            "&amp;": [3],
          },
        });
      }
      throw new Error("unexpected source: " + url);
    });
    const client = createLiteratureClientWithEndpoints(ENDPOINTS, { fetchImpl: impl });

    const found = await client.lookupWorkAbstract(DOI);

    expect(found).toEqual({ abstract: "We study graphs & more.", source: "openalex" });
    expect(calls).toHaveLength(2);
    // DOI slash stays literal in the OpenAlex path (their router does not decode %2F).
    expect(calls[1]?.url).toContain("/works/doi:10.1000/abc");
    expect(calls[1]?.url).not.toContain("%2F");
  });

  it("skips a failing Crossref request and continues with the next source", async () => {
    const { impl } = stubFetch((url) => {
      if (url.startsWith("https://crossref.test/works/")) throw new TypeError("network down");
      if (url.startsWith("https://openalex.test/works/doi:")) {
        return jsonResponse({ abstract_inverted_index: { Recovered: [0], text: [1] } });
      }
      throw new Error("unexpected source: " + url);
    });
    const client = createLiteratureClientWithEndpoints(ENDPOINTS, { fetchImpl: impl });

    await expect(client.lookupWorkAbstract(DOI)).resolves.toEqual({
      abstract: "Recovered text",
      source: "openalex",
    });
  });

  it("falls back to Europe PMC by DOI and strips its JATS abstractText", async () => {
    const { impl, calls } = stubFetch((url) => {
      if (url.startsWith("https://crossref.test/works/")) return crossrefNoAbstract();
      if (url.startsWith("https://openalex.test/works/doi:")) return jsonResponse({});
      if (url.startsWith("https://europepmc.test/search")) {
        return jsonResponse({
          resultList: {
            result: [
              // fuzzy first row must be ignored (different DOI)
              { doi: "10.9999/other", abstractText: "<p>Wrong paper</p>" },
              { doi: "https://doi.org/" + NORMALIZED, abstractText: "<h4>Background</h4><p>JATS &amp; text.</p>" },
            ],
          },
        });
      }
      throw new Error("unexpected source: " + url);
    });
    const client = createLiteratureClientWithEndpoints(ENDPOINTS, { fetchImpl: impl });

    const found = await client.lookupWorkAbstract(DOI);

    expect(found).toEqual({ abstract: "Background JATS & text.", source: "europepmc" });
    expect(calls[2]?.url).toContain("https://europepmc.test/search?");
    expect(calls[2]?.url).toContain("query=DOI%3A%2210.1000%2Fabc%22");
  });

  it("uses Semantic Scholar last and rejects an abstract for a different DOI", async () => {
    const { impl } = stubFetch((url) => {
      if (url.startsWith("https://crossref.test/works/")) return crossrefNoAbstract();
      if (url.startsWith("https://openalex.test/works/doi:")) return jsonResponse({}, 404);
      if (url.startsWith("https://europepmc.test/search")) {
        return jsonResponse({ resultList: { result: [] } });
      }
      if (url.startsWith("https://s2.test/graph/v1/paper/DOI:")) {
        return jsonResponse({
          abstract: "<p>Plain S2 abstract</p>",
          externalIds: { DOI: NORMALIZED },
        });
      }
      throw new Error("unexpected source: " + url);
    });
    const client = createLiteratureClientWithEndpoints(ENDPOINTS, { fetchImpl: impl });

    await expect(client.lookupWorkAbstract(DOI)).resolves.toEqual({
      abstract: "Plain S2 abstract",
      source: "semantic_scholar",
    });

    // A paper record whose externalIds DOI differs must never be attached.
    const mismatched = stubFetch((url) => {
      if (url.startsWith("https://crossref.test/works/")) return crossrefNoAbstract();
      if (url.startsWith("https://openalex.test/works/doi:")) return jsonResponse({}, 404);
      if (url.startsWith("https://europepmc.test/search")) {
        return jsonResponse({ resultList: { result: [] } });
      }
      return jsonResponse({ abstract: "Wrong paper", externalIds: { DOI: "10.9999/other" } });
    });
    const mismatchClient = createLiteratureClientWithEndpoints(ENDPOINTS, {
      fetchImpl: mismatched.impl,
    });
    await expect(mismatchClient.lookupWorkAbstract(DOI)).resolves.toBeNull();
  });

  it("answers null (never throws) when every source fails", async () => {
    const { impl, calls } = stubFetch(() => new Response("upstream down", { status: 503 }));
    const client = createLiteratureClientWithEndpoints(ENDPOINTS, { fetchImpl: impl });

    await expect(client.lookupWorkAbstract(DOI)).resolves.toBeNull();
    expect(calls).toHaveLength(4);
  });

  it("answers null without any request for a blank/invalid DOI", async () => {
    const { impl, calls } = stubFetch(() => jsonResponse({}));
    const client = createLiteratureClientWithEndpoints(ENDPOINTS, { fetchImpl: impl });

    await expect(client.lookupWorkAbstract("   ")).resolves.toBeNull();
    await expect(client.lookupWorkAbstract("https://doi.org/")).resolves.toBeNull();
    expect(calls).toHaveLength(0);
  });

  it("memoizes the result per normalized DOI (one upstream probe per window)", async () => {
    const { impl, calls } = stubFetch((url) => {
      if (url.startsWith("https://crossref.test/works/")) return crossrefWithAbstract("Cached abstract");
      throw new Error("unexpected source: " + url);
    });
    const client = createLiteratureClientWithEndpoints(ENDPOINTS, {
      fetchImpl: impl,
      now: () => 1_000,
    });

    const first = await client.lookupWorkAbstract(DOI);
    const second = await client.lookupWorkAbstract("https://doi.org/" + NORMALIZED);

    expect(first).toEqual({ abstract: "Cached abstract", source: "crossref" });
    expect(second).toEqual(first);
    expect(calls).toHaveLength(1);
  });
});
