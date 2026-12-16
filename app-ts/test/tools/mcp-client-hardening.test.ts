import { describe, expect, it } from "vitest";
import { McpClient, mcpClientStats } from "../../src/mcp/client.js";

interface FakeCall {
  url: string;
  init: RequestInit;
  body: { method?: string; id?: number; params?: Record<string, unknown> };
}

function makeFetch(handler: (call: FakeCall) => Response | Promise<Response>) {
  const calls: FakeCall[] = [];
  const impl = (async (url: RequestInfo | URL, init?: RequestInit) => {
    let body: FakeCall["body"] = {};
    try {
      body = JSON.parse(String(init?.body ?? "{}"));
    } catch {
      body = {};
    }
    const call: FakeCall = { url: String(url), init: init ?? {}, body };
    calls.push(call);
    return handler(call);
  }) as typeof fetch;
  return { impl, calls };
}

function jsonRpc(id: number, result: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), {
    status: 200,
    headers: { "content-type": "application/json", ...headers },
  });
}

const TOOL_SCHEMA = { type: "object", properties: {} };

function standardServer(
  override?: (call: FakeCall) => Response | Promise<Response> | undefined,
) {
  return makeFetch(async (call) => {
    const custom = await override?.(call);
    if (custom) return custom;
    if (call.init.method === "GET") return new Response(null, { status: 405 });
    if (call.init.method === "DELETE") return new Response(null, { status: 200 });
    switch (call.body.method) {
      case "initialize":
        return jsonRpc(
          call.body.id ?? 1,
          {
            protocolVersion: call.body.params?.protocolVersion ?? "2025-06-18",
            capabilities: { tools: {} },
            serverInfo: { name: "test-mcp", version: "1.0.0" },
          },
          { "mcp-session-id": "sess-1" },
        );
      case "notifications/initialized":
        return new Response(null, { status: 202 });
      case "tools/call":
        return jsonRpc(call.body.id ?? 0, { content: [{ type: "text", text: "ok" }] });
      case "tools/list":
        return jsonRpc(call.body.id ?? 0, { tools: [{ name: "list_boards", inputSchema: TOOL_SCHEMA }] });
      case "ping":
        return jsonRpc(call.body.id ?? 0, {});
      default:
        return new Response(null, { status: 404 });
    }
  });
}

const statNamed = (name: string) => mcpClientStats().find((s) => s.name === name);

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error("timed out waiting for condition");
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe("MCP response byte cap (stream-time enforcement)", () => {
  it("aborts and cancels the transport stream as soon as the cap is exceeded", async () => {
    let pulled = 0;
    let cancelled = false;
    const chunk = new Uint8Array(128).fill(0x78);
    const { impl } = standardServer((call) => {
      if (call.body.method !== "tools/call") return undefined;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (pulled >= 100) {
            controller.close();
            return;
          }
          pulled += 1;
          controller.enqueue(chunk.slice());
        },
        cancel() {
          cancelled = true;
        },
      });
      return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
    });
    const client = new McpClient({
      name: "cap-stream",
      url: "http://mcp.test/mcp",
      maxResponseBytes: 512,
      fetchImpl: impl,
    });
    const res = await client.callTool("list_boards", {}, {});
    expect(res.ok).toBe(false);
    expect(res.errorKind).toBe("egress");
    expect(res.error).toMatch(/响应超过大小上限/);
    // The stream was cut off early: a full read would have pulled 100 chunks (~12.8KB).
    expect(pulled).toBeLessThanOrEqual(6);
    expect(pulled).toBeLessThan(100);
    expect(cancelled).toBe(true);
    const stat = statNamed("cap-stream")!;
    expect(stat.responseBytes).toBeGreaterThanOrEqual(512);
    expect(stat.responseBytes).toBeLessThan(5000);
  });

  it("rejects a declared Content-Length over the cap without reading the body", async () => {
    let pulled = 0;
    const { impl } = standardServer((call) => {
      if (call.body.method !== "tools/call") return undefined;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulled += 1;
          controller.enqueue(new Uint8Array(16));
        },
      });
      return new Response(body, {
        status: 200,
        headers: { "content-type": "application/json", "content-length": "999999" },
      });
    });
    const client = new McpClient({
      name: "cap-content-length",
      url: "http://mcp.test/mcp",
      maxResponseBytes: 1024,
      fetchImpl: impl,
    });
    const res = await client.callTool("list_boards", {}, {});
    expect(res.ok).toBe(false);
    expect(res.errorKind).toBe("egress");
    expect(res.error).toMatch(/响应超过大小上限/);
    // The precheck rejects before consuming the body (a stream may be primed once on construction).
    expect(pulled).toBeLessThanOrEqual(1);
  });
});

describe("MCP redirect denial at the client fetch layer", () => {
  it("turns a 3xx into a clean egress error instead of following it", async () => {
    const { impl, calls } = standardServer((call) => {
      if (call.body.method !== "tools/call") return undefined;
      return new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data" } });
    });
    const client = new McpClient({ name: "redirect-deny", url: "http://mcp.test/mcp", fetchImpl: impl });
    const res = await client.callTool("list_boards", {}, {});
    expect(res.ok).toBe(false);
    expect(res.errorKind).toBe("egress");
    expect(res.error).toMatch(/重定向/);
    expect(res.error).toMatch(/默认禁止跟随/);
    expect(calls.every((c) => !c.url.includes("169.254.169.254"))).toBe(true);
  });
});

describe("MCP additive observability metrics", () => {
  it("counts handshakes/durations, response bytes and keeps existing counters", async () => {
    const { impl } = standardServer();
    const client = new McpClient({ name: "metrics-ok", url: "http://mcp.test/mcp", fetchImpl: impl });
    const res = await client.callTool("list_boards", {}, { uid: 5 });
    expect(res.ok).toBe(true);
    const stat = statNamed("metrics-ok")!;
    expect(stat.calls).toBe(1);
    expect(stat.ok).toBe(1);
    expect(stat.activeCalls).toBe(0);
    expect(stat.handshakes).toBe(1);
    expect(stat.handshakeFailures).toBe(0);
    expect(stat.totalHandshakeDurationMs).toBeGreaterThanOrEqual(0);
    expect(stat.lastHandshakeDurationMs).toBeGreaterThanOrEqual(0);
    expect(stat.responseBytes).toBeGreaterThan(0);
    expect(stat.timeouts).toBe(0);
    expect(stat.cancels).toBe(0);
    expect(stat.upstream429).toBe(0);
    expect(stat.upstream503).toBe(0);
  });

  it("tracks active calls while an operation is in flight and clears it afterwards", async () => {
    let finish: (() => void) | undefined;
    const { impl } = standardServer((call) => {
      if (call.body.method !== "tools/call") return undefined;
      return new Promise<Response>((resolve) => {
        finish = () => resolve(jsonRpc(call.body.id ?? 0, { content: [{ type: "text", text: "done" }] }));
      });
    });
    const client = new McpClient({ name: "metrics-active", url: "http://mcp.test/mcp", timeoutMs: 2000, fetchImpl: impl });
    const pending = client.callTool("list_boards", {}, {});
    await waitFor(() => (statNamed("metrics-active")?.activeCalls ?? 0) === 1);
    await waitFor(() => typeof finish === "function");
    expect(statNamed("metrics-active")!.activeCalls).toBe(1);
    expect(statNamed("metrics-active")!.calls).toBe(0); // not completed yet
    finish!();
    await pending;
    expect(statNamed("metrics-active")!.activeCalls).toBe(0);
    expect(statNamed("metrics-active")!.calls).toBe(1);
  });

  it("counts timeouts and cancellations separately while preserving legacy counters", async () => {
    const { impl } = standardServer((call) => {
      if (call.body.method === "tools/call") return new Promise<Response>(() => {});
      return undefined;
    });
    const timeoutClient = new McpClient({
      name: "metrics-timeout",
      url: "http://mcp.test/mcp",
      timeoutMs: 60,
      fetchImpl: impl,
    });
    const timedOut = await timeoutClient.callTool("list_boards", {}, {});
    expect(timedOut.ok).toBe(false);
    expect(timedOut.error).toContain("Request timed out");
    const timeoutStat = statNamed("metrics-timeout")!;
    expect(timeoutStat.timeouts).toBe(1);
    expect(timeoutStat.cancels).toBe(0);
    expect(timeoutStat.calls).toBe(1);

    const { impl: cancelImpl } = standardServer((call) => {
      if (call.body.method === "tools/call") {
        return new Promise<Response>((_, reject) => {
          call.init.signal?.addEventListener("abort", () =>
            reject(new DOMException("This operation was aborted", "AbortError")),
          );
        });
      }
      return undefined;
    });
    const cancelClient = new McpClient({
      name: "metrics-cancel",
      url: "http://mcp.test/mcp",
      timeoutMs: 5000,
      fetchImpl: cancelImpl,
    });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    const cancelled = await cancelClient.callTool("list_boards", {}, { signal: controller.signal });
    expect(cancelled.ok).toBe(false);
    expect(cancelled.error).toBe("MCP 调用已取消");
    const cancelStat = statNamed("metrics-cancel")!;
    expect(cancelStat.cancels).toBe(1);
    expect(cancelStat.timeouts).toBe(0);
    expect(cancelStat.cancelled).toBe(1);
  });

  it("counts handshake failures without losing failure counters", async () => {
    const { impl } = standardServer((call) => {
      if (call.body.method === "initialize") return new Response("boom", { status: 500 });
      return undefined;
    });
    const client = new McpClient({ name: "metrics-handshake-fail", url: "http://mcp.test/mcp", fetchImpl: impl });
    const res = await client.callTool("list_boards", {}, {});
    expect(res.ok).toBe(false);
    const stat = statNamed("metrics-handshake-fail")!;
    expect(stat.handshakes).toBe(1);
    expect(stat.handshakeFailures).toBe(1);
    expect(stat.failed).toBe(1);
  });

  it("counts upstream HTTP 429/503 responses when observable", async () => {
    let mode: "429" | "503" = "429";
    const { impl } = standardServer((call) => {
      if (call.body.method !== "tools/call") return undefined;
      return new Response("busy", { status: mode === "429" ? 429 : 503 });
    });
    const client = new McpClient({ name: "metrics-upstream", url: "http://mcp.test/mcp", fetchImpl: impl });
    const first = await client.callTool("list_boards", { secret: "arg-value" }, {});
    expect(first.ok).toBe(false);
    mode = "503";
    const second = await client.callTool("list_boards", { secret: "arg-value" }, {});
    expect(second.ok).toBe(false);
    const stat = statNamed("metrics-upstream")!;
    expect(stat.upstream429).toBe(1);
    expect(stat.upstream503).toBe(1);
    expect(stat.failed).toBe(2);
    // Metrics/log policy: errors never include tool arguments.
    expect(stat.lastError ?? "").not.toContain("arg-value");
  });
});
