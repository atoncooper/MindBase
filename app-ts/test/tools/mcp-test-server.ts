import http from "node:http";
import https from "node:https";
import tls from "node:tls";

/**
 * Minimal in-process streamable-http MCP server for offline tests. It answers
 * GET (405, no standalone SSE), DELETE (200), initialize, notifications and
 * ping like the content MCP server, and lets each test override tools/list and
 * tools/call. No outbound network access is involved.
 */

export interface CapturedMcpRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: {
    jsonrpc?: string;
    id?: number;
    method?: string;
    params?: Record<string, unknown>;
  } | null;
}

export interface McpToolDef {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export interface McpTestServerOptions {
  tools?: McpToolDef[];
  /** Custom tools/list page; receives the cursor param (undefined for first page). */
  toolsForCursor?: (cursor: string | undefined) => { tools: McpToolDef[]; nextCursor?: string };
  /** Custom tools/call result text. */
  toolResult?: (name: string, args: Record<string, unknown>) => { text: string; isError?: boolean };
  toolsListDelayMs?: number;
  /**
   * Raw request override. Return true when handled; returning false falls
   * through to the default MCP protocol handler.
   */
  rawOverride?: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    record: CapturedMcpRequest,
  ) => boolean | Promise<boolean>;
  /** Start an HTTPS server with the given self-signed cert/key; captures SNI. */
  tls?: { cert: string; key: string; onSni?: (servername: string) => void };
}

export interface StartedMcpServer {
  /** http://127.0.0.1:<port>/mcp (or https://...) */
  url: string;
  port: number;
  calls: CapturedMcpRequest[];
  close(): Promise<void>;
}

function jsonRpc(id: number | undefined, result: unknown, headers: Record<string, string> = {}): [number, Record<string, string>, string] {
  return [200, { "content-type": "application/json", ...headers }, JSON.stringify({ jsonrpc: "2.0", id: id ?? 0, result })];
}

export async function startMcpServer(opts: McpTestServerOptions = {}): Promise<StartedMcpServer> {
  const calls: CapturedMcpRequest[] = [];
  const handler = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const rawBody = Buffer.concat(chunks).toString("utf8");
    let body: CapturedMcpRequest["body"] = null;
    if (rawBody) {
      try {
        body = JSON.parse(rawBody) as CapturedMcpRequest["body"];
      } catch {
        body = null;
      }
    }
    const record: CapturedMcpRequest = {
      method: req.method ?? "GET",
      url: req.url ?? "/",
      headers: req.headers,
      body,
    };
    calls.push(record);

    if (opts.rawOverride) {
      const handled = await opts.rawOverride(req, res, record);
      if (handled) return;
    }

    if (req.method === "GET") {
      res.writeHead(405, { "content-type": "text/plain" });
      res.end("method not allowed");
      return;
    }
    if (req.method === "DELETE") {
      res.writeHead(200);
      res.end();
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405);
      res.end();
      return;
    }
    const method = body?.method;
    const id = body?.id;
    if (method === "initialize") {
      const [status, headers, text] = jsonRpc(
        id,
        {
          protocolVersion: (body?.params?.protocolVersion as string | undefined) ?? "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "test-mcp", version: "1.0.0" },
        },
        { "mcp-session-id": "test-session" },
      );
      res.writeHead(status, headers);
      res.end(text);
      return;
    }
    if (method === "notifications/initialized") {
      res.writeHead(202);
      res.end();
      return;
    }
    if (method === "ping") {
      const [status, headers, text] = jsonRpc(id, {});
      res.writeHead(status, headers);
      res.end(text);
      return;
    }
    if (method === "tools/list") {
      if (opts.toolsListDelayMs) await new Promise((r) => setTimeout(r, opts.toolsListDelayMs));
      const cursor = (body?.params?.cursor as string | undefined) ?? undefined;
      const page = opts.toolsForCursor ? opts.toolsForCursor(cursor) : { tools: opts.tools ?? [] };
      const [status, headers, text] = jsonRpc(id, {
        tools: page.tools.map((t) => ({
          name: t.name,
          ...(t.description !== undefined ? { description: t.description } : {}),
          inputSchema: t.inputSchema ?? { type: "object", properties: {} },
        })),
        ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
      });
      res.writeHead(status, headers);
      res.end(text);
      return;
    }
    if (method === "tools/call") {
      const name = String(body?.params?.name ?? "");
      const args = (body?.params?.arguments as Record<string, unknown> | undefined) ?? {};
      const result = opts.toolResult?.(name, args) ?? { text: `ok:${name}` };
      const [status, headers, text] = jsonRpc(id, {
        content: [{ type: "text", text: result.text }],
        ...(result.isError ? { isError: true } : {}),
      });
      res.writeHead(status, headers);
      res.end(text);
      return;
    }
    res.writeHead(404);
    res.end();
  };

  let server: http.Server | https.Server;
  if (opts.tls) {
    const { cert, key, onSni } = opts.tls;
    server = https.createServer(
      {
        cert,
        key,
        SNICallback: (servername, callback) => {
          onSni?.(servername);
          callback(null, tls.createSecureContext({ cert, key }));
        },
      },
      (req, res) => {
        void handler(req, res).catch(() => {
          if (!res.headersSent) res.writeHead(500);
          res.end();
        });
      },
    );
  } else {
    server = http.createServer((req, res) => {
      void handler(req, res).catch(() => {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
    });
  }

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("test MCP server did not bind a TCP port");
  const port = address.port;
  return {
    url: `${opts.tls ? "https" : "http"}://127.0.0.1:${port}/mcp`,
    port,
    calls,
    async close() {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
