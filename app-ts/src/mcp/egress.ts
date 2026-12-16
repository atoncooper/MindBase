import { lookup as nodeDnsLookup } from "node:dns/promises";
import type { LookupFunction } from "node:net";
import net from "node:net";
import { Agent, fetch as undiciFetch } from "undici";

/**
 * SSRF-safe egress for user-configured MCP servers.
 *
 * The security invariant is "resolve once, validate every answer, pin the TCP
 * connection to a validated address":
 *   - hostnames are never validated and then resolved again by the HTTP stack;
 *     the address we validate is the exact address handed to `net.connect`;
 *   - the original hostname still travels in the Host header and TLS
 *     servername, so certificate verification is performed against the URL
 *     hostname (not the pinned IP);
 *   - every DNS answer must pass the forbidden-range check (a mixed public +
 *     private answer set is rejected as a whole);
 *   - redirects are denied by default; when enabled, every hop is re-validated
 *     for protocol/host/address and re-pinned, and credential headers are
 *     dropped when the hop leaves the current host.
 *
 * Error messages are intentionally generic: they never include resolved
 * internal addresses, because the caller stores or renders them.
 */

export type McpDnsLookup = (
  hostname: string,
  options: { all: true },
) => Promise<Array<{ address: string; family: number }>>;

export const defaultMcpDnsLookup: McpDnsLookup = (hostname, options) => nodeDnsLookup(hostname, options);

export type McpEgressErrorCode = "url" | "dns" | "blocked" | "redirect" | "response_limit";

/** Policy/transport-boundary failure raised by the egress layer (not an upstream MCP error). */
export class McpEgressError extends Error {
  constructor(
    message: string,
    readonly code: McpEgressErrorCode,
  ) {
    super(message);
    this.name = "McpEgressError";
  }
}

export interface McpEgressPolicy {
  /** Dev/test escape hatch: allow loopback/private/LAN targets and local hostnames. */
  allowPrivateHosts?: boolean;
  /** Allow plain http:// endpoints; defaults to false (HTTPS required). */
  allowInsecureHttp?: boolean;
  /** Follow 3xx redirects; defaults to false (redirect responses are rejected). */
  allowRedirects?: boolean;
  /** Maximum redirect hops when allowRedirects is true; clamped to the hard cap of 3. */
  maxRedirects?: number;
  /** Extra CA bundle for hermetic local TLS tests; deployment configuration never sets this. */
  tlsCa?: string;
  /** Additional header names to drop when a redirect changes host (default headers are added by McpClient). */
  sensitiveHeaders?: readonly string[];
  /** Injectable DNS resolver (tests). */
  lookup?: McpDnsLookup;
}

export interface McpEgressEndpointPolicy {
  allowPrivateHosts?: boolean;
  allowInsecureHttp?: boolean;
}

export const HARD_MAX_REDIRECTS = 3;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** Credential / session headers that must not cross a host boundary on redirect. */
const STANDARD_SENSITIVE_HEADERS = [
  "authorization",
  "proxy-authorization",
  "cookie",
  "apikey",
  "x-api-key",
  "x-uid",
  "mcp-session-id",
];

/** Hostnames that always name a local/internal service (unless allowPrivateHosts is set). */
const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "host.docker.internal",
  "metadata.google.internal",
  "metadata.goog",
]);

const METADATA_V4 = new Set([
  "169.254.169.254", // AWS / GCP / Azure / OpenStack link-local metadata
  "169.254.170.2", // AWS ECS task metadata
  "168.63.129.16", // Azure wire server
  "100.100.100.200", // Alibaba Cloud metadata
  "192.0.0.192", // Oracle Cloud metadata
]);

/** Special-purpose IPv4 ranges rejected for egress. */
const FORBIDDEN_V4_RANGES: ReadonlyArray<readonly [string, number]> = [
  ["0.0.0.0", 8], // "this network" / unspecified
  ["10.0.0.0", 8], // RFC1918
  ["100.64.0.0", 10], // CGNAT (also Alibaba metadata)
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local / cloud metadata
  ["172.16.0.0", 12], // RFC1918
  ["192.0.0.0", 24], // IETF protocol assignments (Oracle metadata)
  ["192.0.2.0", 24], // TEST-NET-1 documentation
  ["192.88.99.0", 24], // 6to4 relay anycast (deprecated)
  ["192.168.0.0", 16], // RFC1918
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // TEST-NET-2 documentation
  ["203.0.113.0", 24], // TEST-NET-3 documentation
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved (includes 255.255.255.255 broadcast)
];

export function normalizeHostname(hostname: string): string {
  let host = String(hostname ?? "").trim().toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  if (host.endsWith(".")) host = host.slice(0, -1);
  return host;
}

function v4ToLong(ip: string): number | null {
  if (!net.isIPv4(ip)) return null;
  const parts = ip.split(".").map((p) => Number(p));
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return null;
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

function inV4Range(value: number, base: string, bits: number): boolean {
  const baseLong = v4ToLong(base);
  if (baseLong === null) return false;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (value & mask) === (baseLong & mask);
}

function isForbiddenV4Long(value: number): boolean {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) return true;
  return FORBIDDEN_V4_RANGES.some(([base, bits]) => inV4Range(value, base, bits));
}

function isForbiddenIPv4(ip: string): boolean {
  if (METADATA_V4.has(ip)) return true;
  const value = v4ToLong(ip);
  if (value === null) return true;
  return isForbiddenV4Long(value);
}

/** Parse an IPv6 literal (including embedded-IPv4 forms) into 8 16-bit groups. */
function parseIPv6Groups(input: string): number[] | null {
  let s = String(input ?? "").trim().toLowerCase();
  if (s.startsWith("[") && s.endsWith("]")) s = s.slice(1, -1);
  if (!s || s.includes("%")) return null;
  if (!net.isIPv6(s)) return null;

  const v4Tail = s.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (v4Tail) {
    const v4 = v4ToLong(v4Tail[2]);
    if (v4 === null) return null;
    s = v4Tail[1] + ((v4 >>> 16) & 0xffff).toString(16) + ":" + (v4 & 0xffff).toString(16);
  }

  const halves = s.split("::");
  if (halves.length > 2) return null;
  const parse = (part: string): number[] | null => {
    if (part === "") return [];
    const out = part.split(":").map((g) => Number.parseInt(g, 16));
    return out.some((g) => !Number.isInteger(g) || g < 0 || g > 0xffff) ? null : out;
  };
  const left = parse(halves[0]);
  if (left === null) return null;
  let groups: number[];
  if (halves.length === 2) {
    const right = parse(halves[1]);
    if (right === null) return null;
    const missing = 8 - left.length - right.length;
    if (missing < 1) return null;
    groups = [...left, ...Array<number>(missing).fill(0), ...right];
  } else {
    if (left.length !== 8) return null;
    groups = left;
  }
  return groups;
}

function isForbiddenIPv6(ip: string): boolean {
  const h = parseIPv6Groups(ip);
  // Unparseable IPv6 is treated as unsafe (fail closed).
  if (h === null) return true;
  const embeddedV4 = (hi: number, lo: number): number => ((hi & 0xffff) << 16) | (lo & 0xffff);

  // ::/128 unspecified and ::1/128 loopback.
  if (h.every((g) => g === 0)) return true;
  if (h.slice(0, 7).every((g) => g === 0) && h[7] === 1) return true;

  // IPv4-mapped ::ffff:0:0/96: rejected unconditionally (avoids ambiguity with the embedded v4).
  if (h.slice(0, 5).every((g) => g === 0) && h[5] === 0xffff) return true;

  // IPv4-compatible ::/96 (deprecated): rejected unconditionally as well.
  if (h.slice(0, 6).every((g) => g === 0)) return true;

  // NAT64 well-known 64:ff9b::/96 and local-use 64:ff9b:1::/48: reject forbidden embedded IPv4.
  if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
    return isForbiddenV4Long(embeddedV4(h[6], h[7]));
  }
  if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0x0001) {
    return isForbiddenV4Long(embeddedV4(h[6], h[7]));
  }

  // 6to4 2002::/16: embedded IPv4 in bits 16..47.
  if (h[0] === 0x2002) {
    return isForbiddenV4Long(embeddedV4(h[1], h[2]));
  }

  // Teredo 2001:0::/32: server IPv4 in bits 32..63, obfuscated client IPv4 in bits 96..127.
  if (h[0] === 0x2001 && h[1] === 0x0000) {
    const server = embeddedV4(h[2], h[3]);
    const client = embeddedV4(h[6] ^ 0xffff, h[7] ^ 0xffff);
    return isForbiddenV4Long(server) || isForbiddenV4Long(client);
  }

  // 2001::/23 IETF protocol assignments (benchmarking, ORCHID, AMT, AS112, ...): special-purpose.
  if (h[0] === 0x2001 && (h[1] & 0xfe00) === 0x0000) return true;

  // 2001:db8::/32 documentation.
  if (h[0] === 0x2001 && h[1] === 0x0db8) return true;
  // 3fff::/20 documentation (RFC 9637).
  if (h[0] === 0x3fff && (h[1] & 0xf000) === 0x0000) return true;
  // 100::/64 discard-only.
  if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) return true;
  // fc00::/7 unique local (ULA).
  if ((h[0] & 0xfe00) === 0xfc00) return true;
  // fe80::/10 link-local.
  if ((h[0] & 0xffc0) === 0xfe80) return true;
  // fec0::/10 deprecated site-local.
  if ((h[0] & 0xffc0) === 0xfec0) return true;
  // ff00::/8 multicast.
  if ((h[0] & 0xff00) === 0xff00) return true;
  return false;
}

/**
 * True when an IPv4/IPv6 literal is forbidden for egress. IPv4-mapped IPv6,
 * IPv4-compatible IPv6, CGNAT, link-local (incl. cloud metadata), RFC1918,
 * ULA, multicast, unspecified, documentation/benchmark/reserved and broadcast
 * ranges are all rejected; unparseable input fails closed.
 */
export function isForbiddenIp(ip: string): boolean {
  const host = normalizeHostname(ip);
  const version = net.isIP(host);
  if (version === 4) return isForbiddenIPv4(host);
  if (version === 6) return isForbiddenIPv6(host);
  return true;
}

/** Hostname denylist for local-only names, independent of DNS answers. */
export function isBlockedHostname(hostname: string): boolean {
  const host = normalizeHostname(hostname);
  if (!host) return true;
  return BLOCKED_HOSTNAMES.has(host) || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal");
}

/**
 * Static validation of an MCP endpoint URL: scheme policy (HTTPS by default;
 * plain HTTP only with allowInsecureHttp), no embedded credentials, hostname
 * denylist and forbidden IP literals. No DNS is performed here — resolution and
 * address validation happen in resolvePinnedAddress when the connection is pinned.
 */
export function validateMcpEndpoint(raw: string, policy: McpEgressEndpointPolicy = {}): URL {
  let url: URL;
  try {
    url = new URL(String(raw ?? "").trim());
  } catch {
    throw new McpEgressError("MCP URL 不合法", "url");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new McpEgressError("MCP 仅支持 https/http 协议", "url");
  }
  if (url.protocol === "http:" && policy.allowInsecureHttp !== true) {
    throw new McpEgressError("MCP 仅支持 HTTPS；明文 HTTP 需显式开启 allowInsecureHttp", "url");
  }
  if (url.username || url.password) {
    throw new McpEgressError("MCP URL 不能包含用户名/密码", "url");
  }
  const host = normalizeHostname(url.hostname);
  if (!host) throw new McpEgressError("MCP URL 缺少主机名", "url");
  if (policy.allowPrivateHosts !== true) {
    if (isBlockedHostname(host)) {
      throw new McpEgressError("默认禁止访问本地/私网 MCP 地址", "blocked");
    }
    if (net.isIP(host) && isForbiddenIp(host)) {
      throw new McpEgressError("MCP 地址被禁止（私网/保留地址）", "blocked");
    }
  }
  return url;
}

export interface PinnedAddress {
  address: string;
  family: 4 | 6;
}

/**
 * Resolve a hostname once and validate every returned address; the returned
 * address is the one the TCP connection will be pinned to. Literal IPs are
 * validated directly without a DNS hop. When allowPrivateHosts is false, a
 * single forbidden answer rejects the whole set (including mixed public +
 * private answers).
 */
export async function resolvePinnedAddress(
  hostname: string,
  policy: McpEgressEndpointPolicy & { lookup?: McpDnsLookup } = {},
): Promise<PinnedAddress> {
  const host = normalizeHostname(hostname);
  if (!host) throw new McpEgressError("MCP URL 缺少主机名", "url");
  const literal = net.isIP(host);
  if (literal === 4 || literal === 6) {
    if (policy.allowPrivateHosts !== true && isForbiddenIp(host)) {
      throw new McpEgressError("MCP 地址被禁止（私网/保留地址）", "blocked");
    }
    return { address: host, family: literal };
  }
  if (policy.allowPrivateHosts !== true && isBlockedHostname(host)) {
    throw new McpEgressError("默认禁止访问本地/私网 MCP 地址", "blocked");
  }
  let answers: Array<{ address: string; family: number }>;
  try {
    answers = await (policy.lookup ?? defaultMcpDnsLookup)(host, { all: true });
  } catch {
    throw new McpEgressError("MCP 域名无法解析", "dns");
  }
  if (!Array.isArray(answers) || answers.length === 0) {
    throw new McpEgressError("MCP 域名解析结果为空", "dns");
  }
  if (policy.allowPrivateHosts !== true) {
    for (const answer of answers) {
      if (!answer || typeof answer.address !== "string" || isForbiddenIp(answer.address)) {
        throw new McpEgressError("MCP 域名解析到被禁止的私网/保留地址，已拒绝", "blocked");
      }
    }
  }
  const chosen = answers.find((a) => a && net.isIP(a.address) === 4) ?? answers[0];
  const version = chosen && typeof chosen.address === "string" ? net.isIP(chosen.address) : 0;
  if (version !== 4 && version !== 6) {
    throw new McpEgressError("MCP 域名解析结果无效", "dns");
  }
  return { address: chosen.address, family: version };
}

export interface EgressSession {
  /** fetch-compatible function for one MCP operation (pins DNS and handles redirects). */
  fetch: typeof fetch;
  /** Release pooled sockets; safe to call more than once. */
  close(): Promise<void>;
}

interface UndiciPinnedInit {
  method: string;
  headers: Headers;
  body?: RequestInit["body"] | null;
  signal?: AbortSignal;
  redirect: "manual";
  dispatcher: Agent;
}
type UndiciPinnedFetch = (input: string, init: UndiciPinnedInit) => Promise<Response>;

/**
 * Build a fetch implementation bound to one MCP operation.
 *
 * - DNS is resolved lazily per hostname and cached for the lifetime of this
 *   session, so every request (handshake, tools/call, teardown, redirect hops
 *   to the same host) uses the same validated address; the resolver runs once
 *   per hostname.
 * - The undici Agent's connect lookup only returns already-validated pins; the
 *   original URL hostname stays in the URL and therefore drives the Host header
 *   and TLS SNI / certificate verification.
 * - 3xx responses are rejected unless allowRedirects is enabled; when enabled,
 *   each hop is statically validated and (for a new host) resolved, validated and
 *   pinned before the follow-up request. Sensitive headers are stripped when the
 *   host changes or the scheme downgrades.
 */
export function createEgressFetch(endpointRaw: string, policy: McpEgressPolicy = {}): EgressSession {
  const allowPrivate = policy.allowPrivateHosts === true;
  const allowInsecure = policy.allowInsecureHttp === true;
  const allowRedirects = policy.allowRedirects === true;
  const maxHops = Math.max(0, Math.min(HARD_MAX_REDIRECTS, Math.floor(policy.maxRedirects ?? HARD_MAX_REDIRECTS)));
  const lookupFn = policy.lookup ?? defaultMcpDnsLookup;
  const validate = (raw: string): URL =>
    validateMcpEndpoint(raw, { allowPrivateHosts: allowPrivate, allowInsecureHttp: allowInsecure });

  // Validate the configured endpoint synchronously so a bad scheme/host fails
  // before any resolver or socket work starts.
  validate(endpointRaw);

  const pins = new Map<string, PinnedAddress>();
  const pinPromises = new Map<string, Promise<PinnedAddress>>();
  const ensurePinned = (url: URL): Promise<PinnedAddress> => {
    const host = normalizeHostname(url.hostname);
    const existing = pinPromises.get(host);
    if (existing) return existing;
    const pending = resolvePinnedAddress(host, { allowPrivateHosts: allowPrivate, lookup: lookupFn }).then((pin) => {
      pins.set(host, pin);
      return pin;
    });
    pinPromises.set(host, pending);
    pending.catch(() => {
      pinPromises.delete(host);
    });
    return pending;
  };

  let agent: Agent | undefined;
  const getAgent = (): Agent => {
    if (agent) return agent;
    const pinnedLookup: LookupFunction = (hostname, options, callback) => {
      const pin = pins.get(normalizeHostname(hostname));
      if (!pin) {
        const error = Object.assign(new Error("MCP 地址未通过校验"), { code: "EAI_FAIL" });
        callback(error, "");
        return;
      }
      if (options && (options as { all?: boolean }).all) {
        callback(null, [{ address: pin.address, family: pin.family }]);
      } else {
        callback(null, pin.address, pin.family);
      }
    };
    agent = new Agent({
      connect: {
        lookup: pinnedLookup,
        ...(policy.tlsCa ? { ca: policy.tlsCa } : {}),
      },
    });
    return agent;
  };

  const sensitive = new Set(
    [...STANDARD_SENSITIVE_HEADERS, ...(policy.sensitiveHeaders ?? [])].map((h) => h.toLowerCase()),
  );

  const pinnedFetch = undiciFetch as unknown as UndiciPinnedFetch;

  const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    const request = typeof input === "string" || input instanceof URL ? undefined : input;
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    let current = validate(rawUrl);
    const headers = new Headers(init?.headers ?? request?.headers);
    let method = (init?.method ?? request?.method ?? "GET").toUpperCase();
    let body = init?.body;
    const signal = init?.signal ?? request?.signal ?? undefined;
    let redirects = 0;

    for (;;) {
      await ensurePinned(current);
      const response = await pinnedFetch(current.toString(), {
        method,
        headers,
        body: body as RequestInit["body"] | null,
        signal,
        redirect: "manual",
        dispatcher: getAgent(),
      });

      if (response.status < 300 || response.status >= 400) return response;

      const location = response.headers.get("location");
      await response.body?.cancel().catch(() => undefined);
      if (!allowRedirects) {
        throw new McpEgressError(`MCP 端点返回重定向（HTTP ${response.status}），默认禁止跟随`, "redirect");
      }
      if (!REDIRECT_STATUSES.has(response.status)) {
        throw new McpEgressError(`MCP 端点返回不支持的重定向状态（HTTP ${response.status}），已拒绝`, "redirect");
      }
      if (!location) {
        throw new McpEgressError("MCP 重定向缺少 Location，已拒绝", "redirect");
      }
      if (redirects >= maxHops) {
        throw new McpEgressError(`MCP 重定向次数超过上限（${maxHops}）`, "redirect");
      }
      let target: URL;
      try {
        target = new URL(location, current);
      } catch {
        throw new McpEgressError("MCP 重定向目标 URL 不合法", "redirect");
      }
      // Re-validate scheme, embedded credentials, hostname denylist and literal
      // IPs. A new hostname is resolved, validated and pinned on the next loop
      // iteration before its request is sent; the scheme may not silently
      // downgrade to http unless allowInsecureHttp was explicitly enabled.
      target = validate(target.toString());
      // Match fetch redirect semantics: 303 (and 301/302 for POST) become GET
      // without a body; 307/308 preserve method and body.
      if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === "POST")) {
        method = "GET";
        body = undefined;
        headers.delete("content-type");
        headers.delete("content-length");
        headers.delete("content-encoding");
        headers.delete("transfer-encoding");
      }
      // Never forward credentials or session identity across hosts (or over an
      // https -> http downgrade).
      const hostChanged = normalizeHostname(target.hostname) !== normalizeHostname(current.hostname);
      const downgraded = current.protocol === "https:" && target.protocol === "http:";
      if (hostChanged || downgraded) {
        for (const name of sensitive) headers.delete(name);
      }
      redirects += 1;
      current = target;
    }
  }) as typeof fetch;

  return {
    fetch: fetchImpl,
    async close() {
      const current = agent;
      agent = undefined;
      if (!current) return;
      try {
        await current.destroy();
      } catch {
        // best effort socket cleanup
      }
    },
  };
}
