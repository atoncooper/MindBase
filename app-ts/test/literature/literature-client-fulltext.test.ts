import { describe, expect, it } from "vitest";
import {
  createLiteratureClientWithEndpoints,
  type LiteratureEndpoints,
} from "../../src/clients/literature-client.js";

/**
 * DOI → open-access full text (plan/1.0.29).
 *
 * Layering Unpaywall → OpenAlex → Semantic Scholar → Europe PMC → arXiv is
 * verified offline: the transport is stubbed, the PDF extraction seam returns the
 * text a real doc-parser would extract, and every upstream failure is simulated
 * with non-2xx / thrown / hanging / oversized responses.
 */

const ENDPOINTS: LiteratureEndpoints = {
  crossrefBaseUrl: "https://crossref.test",
  openalexBaseUrl: "https://openalex.test",
  arxivBaseUrl: "https://arxiv.test",
  pubmedBaseUrl: "https://pubmed.test",
  europePmcBaseUrl: "https://europepmc.test",
  semanticScholarBaseUrl: "https://s2.test",
  semanticScholarApiKey: "",
  mailto: "research@example.com",
  maxResults: 10,
  timeoutMs: 2000,
};

const DOI = "10.1000/AbC";
const NORMALIZED = "10.1000/abc";
/** Magic bytes + filler; the fake parser never actually reads the payload. */
const PDF = Buffer.from("%PDF-1.4\nfake body");
const EXTRACTED = "Extracted full text from PDF.";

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

function pdfResponse(body: Buffer = PDF): Response {
  return new Response(body, { status: 200, headers: { "content-type": "application/pdf" } });
}

/** Extraction seam: records the bytes handed to the (real) doc-parser and answers fixed text. */
function fakeParser() {
  const buffers: Buffer[] = [];
  return {
    buffers,
    parsePdf: async (buffer: Buffer) => {
      buffers.push(buffer);
      return EXTRACTED;
    },
  };
}

const unpaywallUrl = "https://api.unpaywall.org/v2/10.1000%2Fabc?email=research%40example.com";

describe("lookupWorkFullText source priority", () => {
  it("uses Unpaywall first, downloads only the https PDF and extracts its text", async () => {
    const parser = fakeParser();
    const { impl, calls } = stubFetch((url) => {
      if (url === unpaywallUrl) {
        return jsonResponse({ best_oa_location: { url_for_pdf: "https://repo.test/paper.pdf" } });
      }
      if (url === "https://repo.test/paper.pdf") return pdfResponse();
      throw new Error("unexpected source: " + url);
    });
    const client = createLiteratureClientWithEndpoints(ENDPOINTS, {
      fetchImpl: impl,
      parsePdf: parser.parsePdf,
    });

    const found = await client.lookupWorkFullText(DOI);

    expect(found).toEqual({
      text: EXTRACTED,
      source: "unpaywall",
      url: "https://repo.test/paper.pdf",
    });
    expect(calls.map((call) => call.url)).toEqual([unpaywallUrl, "https://repo.test/paper.pdf"]);
    expect(parser.buffers).toHaveLength(1);
    expect(parser.buffers[0]?.subarray(0, 5).toString("latin1")).toBe("%PDF-");
  });

  it("skips Unpaywall entirely when no polite-pool email is configured and uses OpenAlex", async () => {
    const parser = fakeParser();
    const { impl, calls } = stubFetch((url) => {
      if (url.startsWith("https://openalex.test/works/doi:")) {
        return jsonResponse({ best_oa_location: { pdf_url: "https://oa.test/paper.pdf" } });
      }
      if (url === "https://oa.test/paper.pdf") return pdfResponse();
      throw new Error("unexpected source: " + url);
    });
    const client = createLiteratureClientWithEndpoints(
      { ...ENDPOINTS, mailto: "" },
      { fetchImpl: impl, parsePdf: parser.parsePdf },
    );

    const found = await client.lookupWorkFullText(DOI);

    expect(found).toMatchObject({ source: "openalex", url: "https://oa.test/paper.pdf" });
    expect(calls.some((call) => call.url.includes("api.unpaywall.org"))).toBe(false);
    expect(calls[0]?.url).toContain("/works/doi:10.1000/abc");
    expect(calls[0]?.url).not.toContain("%2F");
  });

  it("rejects http PDFs and non-PDF landing links, then uses Semantic Scholar", async () => {
    const parser = fakeParser();
    const { impl, calls } = stubFetch((url) => {
      if (url === unpaywallUrl) {
        // http is not fetched; a landing page URL is not fetched either.
        return jsonResponse({
          best_oa_location: { url_for_pdf: "http://repo.test/paper.pdf", url: "https://repo.test/article" },
          oa_locations: [],
        });
      }
      if (url.startsWith("https://openalex.test/works/doi:")) {
        return jsonResponse({ open_access: { oa_url: "https://landing.test/article" } });
      }
      if (url.startsWith("https://s2.test/graph/v1/paper/DOI:")) {
        return jsonResponse({
          externalIds: { DOI: NORMALIZED },
          openAccessPdf: { url: "https://s2-pdf.test/paper.pdf" },
        });
      }
      if (url === "https://s2-pdf.test/paper.pdf") return pdfResponse();
      throw new Error("unexpected source: " + url);
    });
    const client = createLiteratureClientWithEndpoints(ENDPOINTS, {
      fetchImpl: impl,
      parsePdf: parser.parsePdf,
    });

    const found = await client.lookupWorkFullText(DOI);

    expect(found).toMatchObject({ source: "semantic_scholar", url: "https://s2-pdf.test/paper.pdf" });
    // Only the https PDF URL was downloaded; the http copy and HTML landing pages never were.
    expect(calls.some((call) => call.url === "https://repo.test/paper.pdf")).toBe(false);
    expect(calls.some((call) => call.url === "https://repo.test/article")).toBe(false);
    expect(calls.some((call) => call.url === "https://landing.test/article")).toBe(false);
  });

  it("falls back to Europe PMC OA fullTextXML (converted to plain text) when PDF sources miss", async () => {
    const parser = fakeParser();
    const { impl, calls } = stubFetch((url) => {
      if (url === unpaywallUrl) return jsonResponse({ best_oa_location: {} });
      if (url.startsWith("https://openalex.test/works/doi:")) return jsonResponse({});
      if (url.startsWith("https://s2.test/graph/v1/paper/DOI:")) {
        return jsonResponse({ externalIds: { DOI: NORMALIZED }, openAccessPdf: null });
      }
      if (url.startsWith("https://europepmc.test/search")) {
        // fuzzy first row (different DOI) must be ignored
        return jsonResponse({
          resultList: { result: [{ doi: "10.9999/other", pmcid: "PMC999" }, { doi: NORMALIZED, pmcid: "PMC123" }] },
        });
      }
      if (url === "https://europepmc.test/PMC123/fullTextXML") {
        return new Response(
          '<?xml version="1.0"?><article><title>Deep Learning</title><p>We study &amp; things.</p></article>',
          { status: 200, headers: { "content-type": "application/xml" } },
        );
      }
      throw new Error("unexpected source: " + url);
    });
    const client = createLiteratureClientWithEndpoints(ENDPOINTS, {
      fetchImpl: impl,
      parsePdf: parser.parsePdf,
    });

    const found = await client.lookupWorkFullText(DOI);

    expect(found?.source).toBe("europepmc");
    expect(found?.url).toBe("https://europepmc.test/PMC123/fullTextXML");
    expect(found?.text).toContain("Deep Learning");
    expect(found?.text).toContain("We study & things.");
    expect(found?.text).not.toContain("<p>");
    expect(parser.buffers).toHaveLength(0);
    expect(calls.some((call) => call.url.includes("PMC999"))).toBe(false);
  });

  it("locates an arXiv preprint by title when the DOI has no arXiv record, then downloads the PDF", async () => {
    const parser = fakeParser();
    const { impl, calls } = stubFetch((url) => {
      if (url === unpaywallUrl) return jsonResponse({ best_oa_location: {} });
      if (url.startsWith("https://openalex.test/works/doi:")) return jsonResponse({});
      if (url.startsWith("https://s2.test/graph/v1/paper/DOI:")) return jsonResponse({});
      if (url.startsWith("https://europepmc.test/search")) return jsonResponse({ resultList: { result: [] } });
      if (url.startsWith("https://arxiv.test/api/query") && url.includes("all%3A")) {
        return new Response("<?xml version='1.0'?><feed></feed>", {
          status: 200,
          headers: { "content-type": "application/atom+xml" },
        });
      }
      // title fallback: Crossref supplies the metadata-of-record title
      if (url.startsWith("https://crossref.test/works/")) {
        return jsonResponse({ message: { DOI: NORMALIZED, title: ["Attention Is All You Need"] } });
      }
      if (url.startsWith("https://arxiv.test/api/query") && url.includes("ti%3A")) {
        return new Response(
          '<?xml version="1.0"?><feed><entry><id>http://arxiv.org/abs/1706.03762v5</id>' +
            "<title>Attention Is All You Need</title><summary>abstract</summary></entry></feed>",
          { status: 200, headers: { "content-type": "application/atom+xml" } },
        );
      }
      if (url === "https://arxiv.org/pdf/1706.03762v5") return pdfResponse();
      throw new Error("unexpected source: " + url);
    });
    const client = createLiteratureClientWithEndpoints(ENDPOINTS, {
      fetchImpl: impl,
      parsePdf: parser.parsePdf,
    });

    const found = await client.lookupWorkFullText(DOI);

    expect(found).toMatchObject({ source: "arxiv", url: "https://arxiv.org/pdf/1706.03762v5" });
    expect(calls.some((call) => call.url === "https://arxiv.org/pdf/1706.03762v5")).toBe(true);
  });
});

describe("lookupWorkFullText robustness", () => {
  it("skips a PDF whose extraction fails and continues with the next source", async () => {
    const { impl, calls } = stubFetch((url) => {
      if (url === unpaywallUrl) {
        return jsonResponse({ best_oa_location: { url_for_pdf: "https://repo.test/paper.pdf" } });
      }
      if (url === "https://repo.test/paper.pdf") {
        // Not a PDF: the client must refuse it (publisher HTML landing page).
        return new Response("<html>landing</html>", { status: 200, headers: { "content-type": "text/html" } });
      }
      if (url.startsWith("https://openalex.test/works/doi:")) {
        return jsonResponse({ best_oa_location: { pdf_url: "https://oa.test/paper.pdf" } });
      }
      if (url === "https://oa.test/paper.pdf") return pdfResponse();
      throw new Error("unexpected source: " + url);
    });
    const client = createLiteratureClientWithEndpoints(ENDPOINTS, {
      fetchImpl: impl,
      parsePdf: async () => EXTRACTED,
    });

    const found = await client.lookupWorkFullText(DOI);

    expect(found).toMatchObject({ source: "openalex", text: EXTRACTED });
    expect(calls.filter((call) => call.url === "https://repo.test/paper.pdf")).toHaveLength(1);
  });

  it("enforces the download size cap (Content-Length and streamed body)", async () => {
    const parser = fakeParser();
    const oversized = Buffer.concat([Buffer.from("%PDF-"), Buffer.alloc(200, 65)]);
    const { impl, calls } = stubFetch((url) => {
      if (url === unpaywallUrl) {
        return jsonResponse({ best_oa_location: { url_for_pdf: "https://repo.test/big.pdf" } });
      }
      if (url === "https://repo.test/big.pdf") {
        // declared Content-Length is above the injected 100-byte cap
        return new Response(oversized, {
          status: 200,
          headers: { "content-type": "application/pdf", "content-length": String(oversized.byteLength) },
        });
      }
      if (url.startsWith("https://openalex.test/works/doi:")) {
        return jsonResponse({ best_oa_location: { pdf_url: "https://oa.test/small.pdf" } });
      }
      if (url === "https://oa.test/small.pdf") return pdfResponse(Buffer.from("%PDF-small"));
      throw new Error("unexpected source: " + url);
    });
    const client = createLiteratureClientWithEndpoints(ENDPOINTS, {
      fetchImpl: impl,
      parsePdf: parser.parsePdf,
      fullTextMaxBytes: 100,
    });

    const found = await client.lookupWorkFullText(DOI);

    expect(found).toMatchObject({ source: "openalex", url: "https://oa.test/small.pdf" });
    expect(parser.buffers).toHaveLength(1);
    expect(parser.buffers[0]?.byteLength).toBeLessThanOrEqual(100);
    expect(calls.some((call) => call.url === "https://repo.test/big.pdf")).toBe(true);
  });

  it("enforces the download deadline and keeps trying the next source", async () => {
    const parser = fakeParser();
    const { impl } = stubFetch((url) => {
      if (url === unpaywallUrl) {
        return jsonResponse({ best_oa_location: { url_for_pdf: "https://hang.test/paper.pdf" } });
      }
      if (url === "https://hang.test/paper.pdf") return new Promise<Response>(() => undefined);
      if (url.startsWith("https://openalex.test/works/doi:")) {
        return jsonResponse({ best_oa_location: { pdf_url: "https://oa.test/paper.pdf" } });
      }
      if (url === "https://oa.test/paper.pdf") return pdfResponse();
      throw new Error("unexpected source: " + url);
    });
    const client = createLiteratureClientWithEndpoints(ENDPOINTS, {
      fetchImpl: impl,
      parsePdf: parser.parsePdf,
      fullTextTimeoutMs: 20,
    });

    const found = await client.lookupWorkFullText(DOI);

    expect(found).toMatchObject({ source: "openalex" });
  });

  it("enforces the whole-lookup total budget and skips later sources", async () => {
    const { impl, calls } = stubFetch((url) => {
      if (url === unpaywallUrl) return new Promise<Response>(() => undefined);
      throw new Error("unexpected source: " + url);
    });
    const client = createLiteratureClientWithEndpoints(ENDPOINTS, {
      fetchImpl: impl,
      // 30ms whole-lookup budget, hanging first source: the lookup must answer
      // null immediately instead of walking the remaining four sources.
      fullTextTotalBudgetMs: 30,
    });

    const startedAt = Date.now();
    const found = await client.lookupWorkFullText(DOI);
    const elapsed = Date.now() - startedAt;

    expect(found).toBeNull();
    expect(elapsed).toBeLessThan(2000);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(unpaywallUrl);
  });

  it("caps the returned text at the 200k library limit", async () => {
    const { impl } = stubFetch((url) => {
      if (url === unpaywallUrl) {
        return jsonResponse({ best_oa_location: { url_for_pdf: "https://repo.test/paper.pdf" } });
      }
      if (url === "https://repo.test/paper.pdf") return pdfResponse();
      throw new Error("unexpected source: " + url);
    });
    const client = createLiteratureClientWithEndpoints(ENDPOINTS, {
      fetchImpl: impl,
      parsePdf: async () => "x".repeat(250_000),
    });

    const found = await client.lookupWorkFullText(DOI);

    expect(found?.text).toHaveLength(200_000);
  });

  it("answers null (never throws) when every source fails, without a request for a blank DOI", async () => {
    const { impl, calls } = stubFetch(() => new Response("upstream down", { status: 503 }));
    const client = createLiteratureClientWithEndpoints(ENDPOINTS, { fetchImpl: impl });

    await expect(client.lookupWorkFullText(DOI)).resolves.toBeNull();
    expect(calls.length).toBeGreaterThan(0);

    const empty = stubFetch(() => jsonResponse({}));
    const blankClient = createLiteratureClientWithEndpoints(ENDPOINTS, { fetchImpl: empty.impl });
    await expect(blankClient.lookupWorkFullText("   ")).resolves.toBeNull();
    await expect(blankClient.lookupWorkFullText("https://doi.org/")).resolves.toBeNull();
    expect(empty.calls).toHaveLength(0);
  });
});
