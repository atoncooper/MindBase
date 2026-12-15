import { afterEach, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { once } from "node:events";
import { join } from "node:path";

/**
 * content-gw 单测：用本地 HTTP 上游验证它确实注入了 X-Internal-Key，
 * 并透传方法/路径/身份头。不需要 Docker / APISIX。
 */

const children: ChildProcess[] = [];
const servers: Server[] = [];

async function listen(server: Server): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("无法获取测试端口");
  return address.port;
}

async function freePort(): Promise<number> {
  const probe = createServer();
  const port = await listen(probe);
  servers.push(probe);
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  servers.splice(servers.indexOf(probe), 1);
  return port;
}

async function waitForHealth(url: string, child: ChildProcess): Promise<void> {
  const deadline = Date.now() + 5000;
  for (;;) {
    if (child.exitCode !== null) throw new Error("content-gw 提前退出，exitCode=" + child.exitCode);
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // not listening yet
    }
    if (Date.now() > deadline) throw new Error("content-gw 健康检查超时：" + url);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

afterEach(async () => {
  for (const child of children.splice(0)) {
    child.kill();
  }
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

describe("content-gw", () => {
  it("注入 X-Internal-Key 并透传方法/路径/apikey/X-Uid", async () => {
    const seen: IncomingMessage[] = [];
    let upstreamBody = "";
    const upstream = createServer((req, res) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk: string) => {
        body += chunk;
      });
      req.on("end", () => {
        seen.push(req);
        upstreamBody = body;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, key: req.headers["x-internal-key"] }));
      });
    });
    const upstreamPort = await listen(upstream);
    servers.push(upstream);

    const proxyPort = await freePort();
    const child = spawn(process.execPath, [join(import.meta.dirname, "docker", "content-gw.mjs")], {
      env: {
        ...process.env,
        PORT: String(proxyPort),
        CONTENT_BASE_URL: "http://127.0.0.1:" + upstreamPort,
        CONTENT_INTERNAL_KEY: "test-internal-key",
      },
      stdio: "ignore",
    });
    children.push(child);
    await waitForHealth("http://127.0.0.1:" + proxyPort + "/health", child);

    const response = await fetch("http://127.0.0.1:" + proxyPort + "/internal/note/notes?page=1", {
      method: "POST",
      headers: { "content-type": "application/json", "X-Uid": "990001", apikey: "client-key" },
      body: JSON.stringify({ hello: "world" }),
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, key: "test-internal-key" });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.headers["x-internal-key"]).toBe("test-internal-key");
    expect(seen[0]?.headers["x-uid"]).toBe("990001");
    expect(seen[0]?.headers["apikey"]).toBe("client-key");
    expect(seen[0]?.url).toBe("/internal/note/notes?page=1");
    expect(upstreamBody).toBe(JSON.stringify({ hello: "world" }));
  });
});
