import { afterEach, describe, expect, it } from "vitest";
import { createLiteratureClient } from "../../src/infra/literature.js";
import {
  dedupeLiteratureHits,
  normalizeLiteratureSources,
  type LiteratureHit,
} from "../../src/clients/literature-client.js";
import { config } from "../../src/config/index.js";

/**
 * Multi-source literature search (research P1 item 8): PubMed / Europe PMC /
 * Semantic Scholar mapping, cross-source merge+dedupe, per-source degradation
 * and the OpenAlex citation graph. Offline: injectable fetch only.
 */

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
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function xmlResponse(body: string, status = 200): Response {
  return new Response(body, { status, headers: { "content-type": "application/xml" } });
}

function headerValue(init: RequestInit | undefined, name: string): string | null {
  return new Headers(init?.headers).get(name);
}

const literatureConfig = config.academic.literature;
const configSnapshot = { ...literatureConfig };
afterEach(() => {
  Object.assign(literatureConfig, configSnapshot);
});

const crossrefItem = {
  DOI: "10.1000/ABC",
  title: ["Crossref Paper"],
  author: [{ given: "San", family: "Zhang" }],
  issued: { "date-parts": [[2024]] },
  "container-title": ["Nature"],
  URL: "https://doi.org/10.1000/abc",
  abstract: "<jats:p>Crossref abstract.</jats:p>",
  "is-referenced-by-count": 5,
};

const pubmedXml = [
  "<PubmedArticleSet>",
  "<PubmedArticle><MedlineCitation>",
  "<PMID>123456</PMID>",
  "<Article>",
  "<ArticleTitle>Crossref <i>Paper</i></ArticleTitle>",
  "<Abstract><AbstractText Label=\"BACKGROUND\">PubMed abstract.</AbstractText></Abstract>",
  "<AuthorList><Author><LastName>Zhang</LastName><ForeName>San</ForeName></Author></AuthorList>",
  "<Journal><Title>Nature</Title><ISOAbbreviation>Nature</ISOAbbreviation></Journal>",
  "<ELocationID EIdType=\"doi\">10.1000/ABC</ELocationID>",
  "<PubDate><Year>2024</Year></PubDate>",
  "</Article>",
  "</MedlineCitation></PubmedArticle>",
  "<PubmedArticle><MedlineCitation>",
  "<PMID>999</PMID>",
  "<Article>",
  "<ArticleTitle>Second PubMed Paper</ArticleTitle>",
  "<AuthorList><Author><CollectiveName>Research Group</CollectiveName></Author></AuthorList>",
  "<Journal><Title>BMJ</Title></Journal>",
  "<PubDate><MedlineDate>2023 Jan-Feb</MedlineDate></PubDate>",
  "</Article>",
  "</MedlineCitation></PubmedArticle>",
  "</PubmedArticleSet>",
].join("");

const openalexWork = (id: string, title: string, count: number) => ({
  id: "https://openalex.org/" + id,
  title,
  publication_year: 2022,
  doi: "https://doi.org/10.5555/" + id,
  authorships: [{ author: { display_name: "Alice Smith" } }],
  primary_location: { source: { display_name: "Journal of Tests" } },
  cited_by_count: count,
});

describe("source list normalization", () => {
  it("normalizes aliases, drops unknown values and preserves order", () => {
    expect(normalizeLiteratureSources(["pubmed", "semantic-scholar", "bogus", "pubmed"])).toEqual([
      "pubmed",
      "semantic_scholar",
    ]);
    expect(normalizeLiteratureSources("not-a-list")).toEqual([]);
  });
});

describe("PubMed search", () => {
  it("runs esearch then efetch and maps the XML records", async () => {
    literatureConfig.mailto = "";
    const { impl, calls } = stubFetch((url) => {
      if (url.includes("/esearch.fcgi")) return jsonResponse({ esearchresult: { idlist: ["123456", "999"] } });
      return xmlResponse(pubmedXml);
    });
    const client = createLiteratureClient({ fetchImpl: impl });
    const hits = await client.search("graph learning", { source: "pubmed", limit: 5 });
    expect(calls).toHaveLength(2);
    expect(calls[0]?.url).toContain("esearch.fcgi");
    expect(calls[0]?.url).toContain("retmax=5");
    expect(calls[1]?.url).toContain("efetch.fcgi");
    expect(hits).toHaveLength(2);
    expect(hits[0]).toMatchObject({
      source: "pubmed",
      title: "Crossref Paper",
      authors: ["San Zhang"],
      year: 2024,
      venue: "Nature",
      doi: "10.1000/ABC",
      url: "https://pubmed.ncbi.nlm.nih.gov/123456/",
    });
    expect(hits[0]?.abstract).toContain("PubMed abstract");
    expect(hits[1]).toMatchObject({
      title: "Second PubMed Paper",
      authors: ["Research Group"],
      year: 2023,
      venue: "BMJ",
    });
  });
});

describe("Europe PMC search", () => {
  it("maps records and citation counts", async () => {
    const { impl, calls } = stubFetch(() =>
      jsonResponse({
        resultList: {
          result: [
            {
              id: "PPR123",
              source: "PPR",
              title: "<i>Preprint</i> Title",
              authorString: "A B, C D",
              pubYear: "2022",
              journalTitle: "bioRxiv",
              doi: "https://doi.org/10.1101/2022.01.01",
              abstractText: "EPMC abstract",
              citedByCount: 9,
            },
            { id: "no-title" },
          ],
        },
      }),
    );
    const client = createLiteratureClient({ fetchImpl: impl });
    const hits = await client.search("preprint", { source: "europepmc", limit: 3 });
    expect(calls[0]?.url).toContain("/search?");
    expect(calls[0]?.url).toContain("pageSize=3");
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({
      source: "europepmc",
      title: "Preprint Title",
      authors: ["A B", "C D"],
      year: 2022,
      venue: "bioRxiv",
      doi: "10.1101/2022.01.01",
      citationCount: 9,
      url: "https://europepmc.org/article/PPR/PPR123",
    });
  });
});

describe("Semantic Scholar search", () => {
  it("maps the Graph API payload and sends x-api-key when configured", async () => {
    literatureConfig.semanticScholarApiKey = "s2-secret";
    const { impl, calls } = stubFetch(() =>
      jsonResponse({
        data: [
          {
            paperId: "abc123",
            title: "S2 Paper",
            authors: [{ name: "Alice Smith" }, { name: "Bob Jones" }],
            year: 2021,
            venue: "NeurIPS",
            externalIds: { DOI: "10.9999/S2" },
            abstract: "S2 abstract",
            citationCount: 42,
          },
        ],
      }),
    );
    const client = createLiteratureClient({ fetchImpl: impl });
    const hits = await client.search("transformers", { source: "semantic_scholar", limit: 4 });
    expect(calls[0]?.url).toContain("/graph/v1/paper/search");
    expect(headerValue(calls[0]?.init, "x-api-key")).toBe("s2-secret");
    expect(hits[0]).toMatchObject({
      source: "semantic_scholar",
      title: "S2 Paper",
      authors: ["Alice Smith", "Bob Jones"],
      year: 2021,
      venue: "NeurIPS",
      doi: "10.9999/S2",
      citationCount: 42,
      url: "https://www.semanticscholar.org/paper/abc123",
    });
    expect(hits[0]?.abstract).toBe("S2 abstract");
  });
});

describe("multi-source search", () => {
  it("merges and deduplicates hits across sources (DOI identity)", async () => {
    literatureConfig.mailto = "";
    const { impl } = stubFetch((url) => {
      if (url.includes("api.crossref.org")) return jsonResponse({ message: { items: [crossrefItem] } });
      if (url.includes("/esearch.fcgi")) return jsonResponse({ esearchresult: { idlist: ["123456"] } });
      return xmlResponse(pubmedXml);
    });
    const client = createLiteratureClient({ fetchImpl: impl });
    const hits = await client.search("graph", { sources: ["crossref", "pubmed"], limit: 10 });
    // Crossref paper and PubMed record share the DOI -> one merged hit; the
    // second PubMed record (no DOI) survives as its own hit.
    expect(hits).toHaveLength(2);
    const merged = hits.find((hit) => hit.title === "Crossref Paper");
    expect(merged).toMatchObject({ source: "crossref", citationCount: 5 });
    expect(hits.some((hit) => hit.title === "Second PubMed Paper")).toBe(true);
  });

  it("drops a failing source but keeps the successful ones", async () => {
    const { impl } = stubFetch((url) => {
      if (url.includes("api.crossref.org")) return jsonResponse({ error: "down" }, 500);
      return jsonResponse({
        resultList: { result: [{ id: "X1", source: "MED", title: "Only EPMC", authorString: "A B", pubYear: "2020" }] },
      });
    });
    const client = createLiteratureClient({ fetchImpl: impl });
    const hits = await client.search("q", { sources: ["crossref", "europepmc"], limit: 5 });
    expect(hits).toHaveLength(1);
    expect(hits[0]?.title).toBe("Only EPMC");
  });

  it("rejects with every failure reason when all sources fail", async () => {
    const { impl } = stubFetch(() => jsonResponse({}, 500));
    const client = createLiteratureClient({ fetchImpl: impl });
    await expect(
      client.search("q", { sources: ["crossref", "europepmc"], limit: 5 }),
    ).rejects.toThrow(/多源检索全部失败/);
  });

  it("dedupe helper enriches missing metadata and keeps the max citation count", () => {
    const left: LiteratureHit = {
      source: "crossref",
      title: "Paper",
      authors: ["A"],
      doi: "10.1/abc",
      year: 2024,
    };
    const right: LiteratureHit = {
      source: "openalex",
      title: "Paper",
      authors: ["A"],
      doi: "https://doi.org/10.1/ABC",
      abstract: "filled",
      citationCount: 7,
    };
    const merged = dedupeLiteratureHits([left, right], 10);
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({
      source: "crossref",
      abstract: "filled",
      citationCount: 7,
      year: 2024,
    });
  });
});

describe("OpenAlex citation graph", () => {
  function graphFetch(options: { failRelated?: boolean } = {}) {
    return stubFetch((url) => {
      if (url.includes("/works/doi:")) {
        return jsonResponse({
          id: "https://openalex.org/W1",
          referenced_works: ["https://openalex.org/W2", "https://openalex.org/W3"],
        });
      }
      if (url.includes("filter=cites%3AW1") || url.includes("filter=cites:W1")) {
        return jsonResponse({ results: [openalexWork("W9", "Citing Paper", 3)] });
      }
      if (url.includes("ids.openalex")) {
        return jsonResponse({ results: [openalexWork("W2", "Referenced Paper", 1)] });
      }
      if (url.includes("related_to")) {
        if (options.failRelated) return jsonResponse({}, 500);
        return jsonResponse({ results: [openalexWork("W3", "Related Paper", 2)] });
      }
      return jsonResponse({ error: "unexpected" }, 500);
    });
  }

  it("fetches cited-by / references / related sections", async () => {
    const { impl, calls } = graphFetch();
    const client = createLiteratureClient({ fetchImpl: impl });
    const graph = await client.citationGraph!("10.1000/ABC", { limit: 5 });
    expect(graph.workId).toBe("W1");
    expect(graph.doi).toBe("10.1000/abc");
    expect(graph.citedBy.map((hit) => hit.title)).toEqual(["Citing Paper"]);
    expect(graph.references.map((hit) => hit.title)).toEqual(["Referenced Paper"]);
    expect(graph.related.map((hit) => hit.title)).toEqual(["Related Paper"]);
    expect(calls.length).toBeGreaterThanOrEqual(4);
  });

  it("degrades one unavailable edge to an empty array", async () => {
    const { impl } = graphFetch({ failRelated: true });
    const client = createLiteratureClient({ fetchImpl: impl });
    const graph = await client.citationGraph!("10.1000/ABC", { limit: 5 });
    expect(graph.citedBy).toHaveLength(1);
    expect(graph.references).toHaveLength(1);
    expect(graph.related).toEqual([]);
  });

  it("rejects an invalid DOI before any request", async () => {
    const { impl, calls } = graphFetch();
    const client = createLiteratureClient({ fetchImpl: impl });
    await expect(client.citationGraph!("")).rejects.toThrow(/DOI/);
    expect(calls).toHaveLength(0);
  });
});
