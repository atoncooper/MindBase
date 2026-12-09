import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { InternalServiceClient as InfraInternalServiceClient } from "../../src/infra/http.js";
import { InternalServiceClient as LegacyInternalServiceClient } from "../../src/transport/internal-client.js";

/**
 * Offline tests for the infra outbound HTTP transport (moved verbatim from
 * transport/internal-client.ts). A loopback HTTP server stands in for the Go
 * services, so the wire contract — apikey/X-Uid headers, JSON body handling,
 * {detail} error mapping, baseUrl trimming and the request deadline — is
 * verified without touching any real service.
 */

class ProbeClient extends InfraInternalServiceClient {
  constructor(opts: { baseUrl: string; apiKey?: string; timeoutMs: number }) {
    super(opts, "probe");
  }

  send(method: string, path: string, body?: unknown, uid?: string): Promise<Response> {
    return this.request(method, path, body, uid);
  }

  parse<T>(res: Response, what: string): Promise<T> {
    return this.json<T>(res, what);
  }

  failure(message: string, status?: number): Error {
    return this.error(message, status);
  }
}

interface RecordedRequest {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: string;
}

const requests: RecordedRequest[] = [];
let server: Server;
let baseUrl = "";

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += String(chunk);
    });
    req.on("end", () => {
      const url = req.url ?? "";
      requests.push({ method: req.method ?? "", url, headers: req.headers, body });
      if (url === "/slow") {
        // Longer than the client deadline in the timeout test.
        setTimeout(() => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ slow: true }));
        }, 200);
        return;
      }
      if (url === "/detail-error") {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ detail: "bad input" }));
        return;
      }
      if (url === "/raw-error") {
        res.writeHead(500, { "content-type": "text/plain" });
        res.end("boom");
        return;
      }
      if (url === "/empty") {
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, echo: body ? (JSON.parse(body) as unknown) : null }));
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address !== "object") throw new Error("test server did not bind");
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
});

beforeEach(() => {
  requests.length = 0;
});

describe("infra/http transport", () => {
  it("transport/internal-client.ts re-exports the exact same class", () => {
    expect(LegacyInternalServiceClient).toBe(InfraInternalServiceClient);
  });

  it("sends apikey + X-Uid and parses a JSON body (trailing baseUrl slash trimmed)", async () => {
    const client = new ProbeClient({ baseUrl: baseUrl + "/", apiKey: "test-key", timeoutMs: 2000 });
    const res = await client.send("GET", "/echo", undefined, "42");
    const body = await client.parse<{ ok: boolean }>(res, "echo");

    expect(body.ok).toBe(true);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ method: "GET", url: "/echo" });
    expect(requests[0]?.headers.apikey).toBe("test-key");
    expect(requests[0]?.headers["x-uid"]).toBe("42");
  });

  it("serializes a body as JSON with Content-Type and omits X-Uid when absent", async () => {
    const client = new ProbeClient({ baseUrl, apiKey: "test-key", timeoutMs: 2000 });
    const res = await client.send("POST", "/echo", { uid: "7", nested: { a: 1 } });
    const body = await client.parse<{ echo: unknown }>(res, "echo");

    expect(body.echo).toEqual({ uid: "7", nested: { a: 1 } });
    expect(requests[0]?.headers["content-type"]).toBe("application/json");
    expect(requests[0]?.headers["x-uid"]).toBeUndefined();
  });

  it("maps a non-2xx {detail} body to the service-labeled error", async () => {
    const client = new ProbeClient({ baseUrl, apiKey: "k", timeoutMs: 2000 });
    await expect(client.parse(await client.send("GET", "/detail-error"), "probe call")).rejects.toThrow(
      "[probe] bad input",
    );
  });

  it("keeps the raw body when the error response is not JSON", async () => {
    const client = new ProbeClient({ baseUrl, timeoutMs: 2000 });
    await expect(client.parse(await client.send("GET", "/raw-error"), "probe call")).rejects.toThrow("[probe] boom");
  });

  it("maps an empty 2xx body to {}", async () => {
    const client = new ProbeClient({ baseUrl, timeoutMs: 2000 });
    await expect(client.parse(await client.send("GET", "/empty"), "empty")).resolves.toEqual({});
  });

  it("aborts a request that exceeds timeoutMs", async () => {
    const client = new ProbeClient({ baseUrl, timeoutMs: 25 });
    await expect(client.send("GET", "/slow")).rejects.toThrow();
  });

  it("default error carries the service label and an overridable hook", () => {
    const client = new ProbeClient({ baseUrl, timeoutMs: 2000 });
    expect(client.failure("nope").message).toBe("[probe] nope");
  });
});
