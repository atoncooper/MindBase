import { describe, expect, it } from "vitest";
import {
  createEgressFetch,
  isForbiddenIp,
  resolvePinnedAddress,
  validateMcpEndpoint,
  type McpDnsLookup,
} from "../../src/mcp/egress.js";
import { startMcpServer } from "./mcp-test-server.js";
import { MCP_PIN_TEST_CERT as cert, MCP_PIN_TEST_KEY as key } from "./fixtures/mcp-pin-tls.js";

function fakeResolver(map: Record<string, Array<{ address: string; family: number }>>): {
  lookup: McpDnsLookup;
  calls: string[];
} {
  const calls: string[] = [];
  const lookup: McpDnsLookup = async (hostname) => {
    calls.push(hostname);
    const answers = map[hostname];
    if (!answers) {
      const error = new Error("ENOTFOUND") as NodeJS.ErrnoException;
      error.code = "ENOTFOUND";
      throw error;
    }
    return answers;
  };
  return { lookup, calls };
}

const v4 = (address: string) => [{ address, family: 4 }];
const v6 = (address: string) => [{ address, family: 6 }];

describe("forbidden address classification", () => {
  it("rejects private, loopback, link-local, CGNAT, metadata, documentation, benchmark, multicast and reserved IPv4", () => {
    for (const ip of [
      "0.0.0.0",
      "10.0.0.1",
      "10.255.255.255",
      "100.64.0.1",
      "100.100.100.200",
      "127.0.0.1",
      "127.1.2.3",
      "169.254.169.254",
      "169.254.1.1",
      "172.16.0.1",
      "172.31.255.255",
      "192.0.0.192",
      "192.0.2.10",
      "192.88.99.1",
      "192.168.1.1",
      "198.18.0.1",
      "198.19.255.255",
      "198.51.100.7",
      "203.0.113.9",
      "224.0.0.1",
      "239.255.255.250",
      "240.0.0.1",
      "255.255.255.255",
      "168.63.129.16",
    ]) {
      expect(isForbiddenIp(ip), ip).toBe(true);
    }
  });

  it("allows public IPv4 addresses", () => {
    for (const ip of ["8.8.8.8", "1.1.1.1", "93.184.216.34", "172.32.0.1", "100.128.0.1"]) {
      expect(isForbiddenIp(ip), ip).toBe(false);
    }
  });

  it("rejects IPv6 loopback, ULA, link-local, multicast, documentation, benchmark and other reserved ranges", () => {
    for (const ip of [
      "::",
      "::1",
      "fc00::1",
      "fd12:3456:789a::1",
      "fe80::1",
      "febf::1",
      "fec0::1",
      "ff02::1",
      "ff00::",
      "100::1",
      "2001:db8::1",
      "2001:2::1",
      "2001:10::1",
      "2001:20::1",
      "3fff::1",
      "2001:4860:4860::8888", // sanity: public, checked below
    ].slice(0, -1)) {
      expect(isForbiddenIp(ip), ip).toBe(true);
    }
  });

  it("rejects IPv4-mapped, IPv4-compatible, NAT64, 6to4 and Teredo forms with embedded private IPv4", () => {
    for (const ip of [
      "::ffff:127.0.0.1",
      "::ffff:10.0.0.1",
      "::ffff:7f00:1", // hex form of ::ffff:127.0.0.1
      "::ffff:8.8.8.8", // mapped form rejected regardless of embedded public v4
      "::127.0.0.1", // IPv4-compatible
      "::10.0.0.5",
      "64:ff9b::7f00:1", // NAT64 -> 127.0.0.1
      "64:ff9b::a00:1", // NAT64 -> 10.0.0.1
      "64:ff9b:1::7f00:1", // local-use NAT64 -> 127.0.0.1
      "2002:7f00:1::", // 6to4 -> 127.0.0.1
      "2002:a00:1::", // 6to4 -> 10.0.0.1
      "2001:0:808:808:0:0:80ff:fffe", // Teredo client 127.0.0.1
    ]) {
      expect(isForbiddenIp(ip), ip).toBe(true);
    }
  });

  it("allows public IPv6 unicast and 6to4/NAT64 with public embedded IPv4", () => {
    for (const ip of [
      "2606:4700:4700::1111",
      "2001:4860:4860::8888",
      "2a00:1450:4001:81b::200e",
      "2002:808:808::", // 6to4 with embedded 8.8.8.8
      "64:ff9b::808:808", // NAT64 with embedded 8.8.8.8
    ]) {
      expect(isForbiddenIp(ip), ip).toBe(false);
    }
  });

  it("fails closed for unparseable input", () => {
    expect(isForbiddenIp("not-an-ip")).toBe(true);
    expect(isForbiddenIp(" 8.8.8.8 ")).toBe(false); // normalized
    expect(isForbiddenIp("[::1]")).toBe(true);
  });
});

describe("validateMcpEndpoint", () => {
  it("requires HTTPS by default and allows plain HTTP only with the explicit flag", () => {
    expect(() => validateMcpEndpoint("http://mcp.example.com/mcp")).toThrow(/HTTPS/);
    expect(() => validateMcpEndpoint("http://mcp.example.com/mcp", { allowPrivateHosts: true })).toThrow(/HTTPS/);
    expect(validateMcpEndpoint("http://mcp.example.com/mcp", { allowInsecureHttp: true }).protocol).toBe("http:");
    expect(validateMcpEndpoint("https://mcp.example.com/mcp").protocol).toBe("https:");
  });

  it("rejects embedded credentials, non-http schemes and local/internal hostnames", () => {
    expect(() => validateMcpEndpoint("ftp://mcp.example.com/mcp")).toThrow();
    expect(() => validateMcpEndpoint("https://user:pass@mcp.example.com/mcp")).toThrow(/用户名/);
    for (const url of [
      "https://localhost/mcp",
      "https://foo.local/mcp",
      "https://svc.internal/mcp",
      "https://host.docker.internal/mcp",
      "https://metadata.google.internal/mcp",
    ]) {
      expect(() => validateMcpEndpoint(url), url).toThrow(/禁止/);
    }
  });

  it("rejects forbidden IP literals and IPv6 bracket forms", () => {
    for (const url of [
      "https://127.0.0.1/mcp",
      "https://169.254.169.254/latest/meta-data",
      "https://[::1]/mcp",
      "https://[fc00::1]/mcp",
      "https://[::ffff:127.0.0.1]/mcp",
      "https://[64:ff9b::7f00:1]/mcp",
    ]) {
      expect(() => validateMcpEndpoint(url), url).toThrow(/禁止|URL/);
    }
  });

  it("allowPrivateHosts permits local hostnames/private IP literals but still rejects bad URLs", () => {
    expect(validateMcpEndpoint("https://localhost:8443/mcp", { allowPrivateHosts: true }).hostname).toBe("localhost");
    expect(validateMcpEndpoint("https://127.0.0.1:8443/mcp", { allowPrivateHosts: true }).hostname).toBe("127.0.0.1");
    expect(() => validateMcpEndpoint("https://user:pw@localhost/mcp", { allowPrivateHosts: true })).toThrow(/用户名/);
  });
});

describe("resolvePinnedAddress", () => {
  it("resolves once, validates every answer and pins a validated address", async () => {
    const { lookup, calls } = fakeResolver({ "mcp.fake.test": v4("93.184.216.34") });
    const pin = await resolvePinnedAddress("mcp.fake.test", { lookup });
    expect(pin).toEqual({ address: "93.184.216.34", family: 4 });
    expect(calls).toEqual(["mcp.fake.test"]);
  });

  it("rejects a mixed public + private answer set without leaking the private address", async () => {
    const { lookup, calls } = fakeResolver({
      "mcp.fake.test": [{ address: "93.184.216.34", family: 4 }, { address: "10.0.0.5", family: 4 }],
    });
    await expect(resolvePinnedAddress("mcp.fake.test", { lookup })).rejects.toMatchObject({ code: "blocked" });
    await expect(resolvePinnedAddress("mcp.fake.test", { lookup })).rejects.not.toThrow(/10\.0\.0\.5/);
    expect(calls).toEqual(["mcp.fake.test", "mcp.fake.test"]);
  });

  it("rejects IPv4-mapped and special DNS answers", async () => {
    for (const address of ["::ffff:127.0.0.1", "169.254.169.254", "::1", "2001:db8::1", "100.64.0.9"]) {
      const { lookup } = fakeResolver({ "mcp.fake.test": [{ address, family: address.includes(":") ? 6 : 4 }] });
      await expect(resolvePinnedAddress("mcp.fake.test", { lookup }), address).rejects.toMatchObject({ code: "blocked" });
    }
  });

  it("validates IP literals without DNS and rejects forbidden ones", async () => {
    const { lookup, calls } = fakeResolver({});
    await expect(resolvePinnedAddress("169.254.169.254", { lookup })).rejects.toMatchObject({ code: "blocked" });
    await expect(resolvePinnedAddress("::ffff:127.0.0.1", { lookup })).rejects.toMatchObject({ code: "blocked" });
    expect(calls).toEqual([]);
    await expect(resolvePinnedAddress("93.184.216.34", { lookup })).resolves.toEqual({ address: "93.184.216.34", family: 4 });
  });

  it("maps resolver failures and empty answers to clean dns errors", async () => {
    const { lookup } = fakeResolver({});
    await expect(resolvePinnedAddress("missing.fake.test", { lookup })).rejects.toMatchObject({ code: "dns" });
    const empty: McpDnsLookup = async () => [];
    await expect(resolvePinnedAddress("empty.fake.test", { lookup: empty })).rejects.toMatchObject({ code: "dns" });
  });

  it("allowPrivateHosts permits a private pin (dev/test escape hatch)", async () => {
    const { lookup } = fakeResolver({ "mcp.fake.test": v4("127.0.0.1") });
    await expect(resolvePinnedAddress("mcp.fake.test", { lookup })).rejects.toMatchObject({ code: "blocked" });
    await expect(resolvePinnedAddress("mcp.fake.test", { lookup, allowPrivateHosts: true })).resolves.toEqual({
      address: "127.0.0.1",
      family: 4,
    });
  });
});

describe("pinned egress against local servers", () => {
  it("pins TCP to the resolved local address while preserving the Host header, resolving once", async () => {
    const server = await startMcpServer();
    try {
      const { lookup, calls } = fakeResolver({ "mcp.fake.test": v4("127.0.0.1") });
      const url = `http://mcp.fake.test:${server.port}/mcp`;
      const session = createEgressFetch(url, { allowPrivateHosts: true, allowInsecureHttp: true, lookup });
      try {
        const res = await session.fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json", Authorization: "Bearer secret" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
        });
        expect(res.status).toBe(200);
        // A second request (as the SDK opens several per short session) reuses the pinned resolution.
        await session.fetch(url, { method: "DELETE" });
        expect(server.calls).toHaveLength(2);
        expect(server.calls[0].headers.host).toBe(`mcp.fake.test:${server.port}`);
        expect(server.calls[0].headers.authorization).toBe("Bearer secret");
        expect(calls).toEqual(["mcp.fake.test"]);
      } finally {
        await session.close();
      }
    } finally {
      await server.close();
    }
  });

  it("rejects private/mixed DNS answers from the user endpoint before any connection", async () => {
    const server = await startMcpServer();
    try {
      for (const answers of [
        v4("127.0.0.1"),
        [{ address: "93.184.216.34", family: 4 }, { address: "10.0.0.5", family: 4 }],
        v6("::ffff:127.0.0.1"),
      ]) {
        const { lookup } = fakeResolver({ "mcp.fake.test": answers });
        const url = `https://mcp.fake.test:${server.port}/mcp`;
        const session = createEgressFetch(url, { lookup });
        await expect(session.fetch(url, { method: "GET" })).rejects.toMatchObject({ code: "blocked" });
        await session.close();
      }
      expect(server.calls).toHaveLength(0);
    } finally {
      await server.close();
    }
  });

  it("HTTPS pins the TCP address while TLS SNI and certificate verification use the original hostname", async () => {
    const sni: string[] = [];
    const server = await startMcpServer({ tls: { cert, key, onSni: (name) => sni.push(name) } });
    try {
      const { lookup, calls } = fakeResolver({
        "mcp-pin.test": v4("127.0.0.1"),
        "wrong-pin.test": v4("127.0.0.1"),
      });
      const url = `https://mcp-pin.test:${server.port}/mcp`;
      const session = createEgressFetch(url, { allowPrivateHosts: true, lookup, tlsCa: cert });
      try {
        const res = await session.fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
        });
        expect(res.status).toBe(200);
        expect(sni).toContain("mcp-pin.test");
        expect(server.calls[0].headers.host).toBe(`mcp-pin.test:${server.port}`);
        expect(calls).toEqual(["mcp-pin.test"]);
      } finally {
        await session.close();
      }

      // Same pinned address, different URL hostname: certificate verification
      // must still check the URL hostname (not the pinned IP), so it fails.
      const wrongUrl = `https://wrong-pin.test:${server.port}/mcp`;
      const wrongSession = createEgressFetch(wrongUrl, { allowPrivateHosts: true, lookup, tlsCa: cert });
      try {
        const before = server.calls.length;
        let failure: unknown;
        try {
          await wrongSession.fetch(wrongUrl, { method: "GET" });
        } catch (err) {
          failure = err;
        }
        expect(failure).toBeInstanceOf(Error);
        const cause = (failure as { cause?: unknown }).cause;
        const causeText = cause instanceof Error ? cause.message : String(cause);
        expect(causeText).toMatch(/altnames|hostname|certificate/i);
        expect(server.calls.length).toBe(before);
      } finally {
        await wrongSession.close();
      }
    } finally {
      await server.close();
    }
  });

  it("denies redirects by default with a clean error and never contacts the target", async () => {
    const target = await startMcpServer();
    const redirector = await startMcpServer({
      rawOverride: (req, res) => {
        if (req.method === "POST") {
          res.writeHead(307, { location: target.url });
          res.end();
          return true;
        }
        return false;
      },
    });
    try {
      const { lookup } = fakeResolver({ "mcp.fake.test": v4("127.0.0.1") });
      const url = `http://mcp.fake.test:${redirector.port}/mcp`;
      const session = createEgressFetch(url, { allowPrivateHosts: true, allowInsecureHttp: true, lookup });
      try {
        await expect(session.fetch(url, { method: "POST", body: "{}" })).rejects.toMatchObject({ code: "redirect" });
        await expect(session.fetch(url, { method: "POST", body: "{}" })).rejects.toThrow(/重定向/);
      } finally {
        await session.close();
      }
      expect(target.calls).toHaveLength(0);
    } finally {
      await redirector.close();
      await target.close();
    }
  });

  it("follows opt-in redirects across hosts, re-pins each host and strips credentials on host change", async () => {
    const target = await startMcpServer();
    const redirector = await startMcpServer({
      rawOverride: (req, res) => {
        if (req.method === "POST") {
          res.writeHead(307, { location: `http://b.fake.test:${target.port}/mcp` });
          res.end();
          return true;
        }
        return false;
      },
    });
    try {
      const { lookup, calls } = fakeResolver({
        "a.fake.test": v4("127.0.0.1"),
        "b.fake.test": v4("127.0.0.1"),
      });
      const url = `http://a.fake.test:${redirector.port}/mcp`;
      const session = createEgressFetch(url, {
        allowPrivateHosts: true,
        allowInsecureHttp: true,
        allowRedirects: true,
        maxRedirects: 3,
        lookup,
        sensitiveHeaders: ["authorization", "x-secret"],
      });
      try {
        const res = await session.fetch(url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            Authorization: "Bearer top-secret",
            "X-Secret": "custom-secret",
            "X-Uid": "42",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
        });
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ id: 1 });
      } finally {
        await session.close();
      }
      expect(calls).toEqual(["a.fake.test", "b.fake.test"]);
      expect(target.calls).toHaveLength(1);
      expect(target.calls[0].headers.host).toBe(`b.fake.test:${target.port}`);
      // Credentials/identity must not silently follow the redirect to another host.
      expect(target.calls[0].headers.authorization).toBeUndefined();
      expect(target.calls[0].headers["x-secret"]).toBeUndefined();
      expect(target.calls[0].headers["x-uid"]).toBeUndefined();
      expect(target.calls[0].headers["content-type"]).toBe("application/json");
      expect(redirector.calls[0].headers.authorization).toBe("Bearer top-secret");
    } finally {
      await redirector.close();
      await target.close();
    }
  });

  it("re-validates redirect targets: an https endpoint may not downgrade to plain http when insecure HTTP is disabled", async () => {
    const redirector = await startMcpServer({
      tls: { cert, key },
      rawOverride: (req, res) => {
        if (req.method === "POST") {
          res.writeHead(302, { location: `http://mcp-pin.test:${redirector.port}/next` });
          res.end();
          return true;
        }
        return false;
      },
    });
    try {
      const { lookup } = fakeResolver({ "mcp-pin.test": v4("127.0.0.1") });
      const url = `https://mcp-pin.test:${redirector.port}/mcp`;
      const session = createEgressFetch(url, {
        allowPrivateHosts: true,
        allowInsecureHttp: false,
        allowRedirects: true,
        maxRedirects: 3,
        lookup,
        tlsCa: cert,
      });
      try {
        await expect(session.fetch(url, { method: "POST", body: "{}" })).rejects.toMatchObject({ code: "url" });
        await expect(session.fetch(url, { method: "POST", body: "{}" })).rejects.toThrow(/HTTPS/);
      } finally {
        await session.close();
      }
      expect(redirector.calls).toHaveLength(2);
    } finally {
      await redirector.close();
    }
  });

  it("bounds redirect hops at the configured budget and clamps the hard cap to 3", async () => {
    const loop = await startMcpServer({
      rawOverride: (req, res) => {
        if (req.method === "POST") {
          res.writeHead(307, { location: "/mcp" });
          res.end();
          return true;
        }
        return false;
      },
    });
    try {
      const { lookup } = fakeResolver({ "loop.fake.test": v4("127.0.0.1") });
      const url = `http://loop.fake.test:${loop.port}/mcp`;
      const session = createEgressFetch(url, {
        allowPrivateHosts: true,
        allowInsecureHttp: true,
        allowRedirects: true,
        maxRedirects: 2,
        lookup,
      });
      try {
        await expect(session.fetch(url, { method: "POST", body: "{}" })).rejects.toThrow(/上限（2）/);
      } finally {
        await session.close();
      }
      expect(loop.calls).toHaveLength(3);

      const clamped = createEgressFetch(url, {
        allowPrivateHosts: true,
        allowInsecureHttp: true,
        allowRedirects: true,
        maxRedirects: 99,
        lookup,
      });
      loop.calls.length = 0;
      try {
        await expect(clamped.fetch(url, { method: "POST", body: "{}" })).rejects.toThrow(/上限（3）/);
      } finally {
        await clamped.close();
      }
      expect(loop.calls).toHaveLength(4);
    } finally {
      await loop.close();
    }
  });
});
