/**
 * Outbound HTTP transport for internal M2M calls (infra connection layer).
 *
 * This module owns the transport plumbing only: baseUrl normalization, the
 * apikey header, request timeouts, JSON body parsing and the Go wire error
 * convention ({"detail": ...}). Domain semantics (caching, fail-open vs
 * fail-closed, typed errors via the error() hook) stay in each
 * `src/clients/*` adapter — each Go service remains the authority for its own
 * data (AGENTS.md §2.13-§2.19).
 *
 * `src/transport/internal-client.ts` re-exports this file for compatibility;
 * clients and new code import from here. Connection values (baseUrl/apiKey/
 * timeout) come from `infra/service-clients.ts` and are injected by the
 * composition root — this layer never reads config.
 */

export interface InternalClientOptions {
  baseUrl: string;
  apiKey?: string;
  timeoutMs: number;
}

export class InternalServiceClient {
  protected readonly baseUrl: string;
  protected readonly apiKey: string;
  protected readonly timeoutMs: number;

  constructor(
    opts: InternalClientOptions,
    /** service label for logs/error context, e.g. "app-user" */
    private readonly service: string,
  ) {
    this.baseUrl = opts.baseUrl.replace(/\/$/, "");
    this.apiKey = opts.apiKey ?? "";
    this.timeoutMs = opts.timeoutMs;
  }

  /** Map a failed call to the domain client's own error type (override). */
  protected error(message: string, status?: number): Error {
    return new Error(`[${this.service}] ${message}`);
  }

  /** apikey rides every M2M call; uid becomes the gateway-injected identity header. */
  protected headers(uid?: string, extra?: Record<string, string>): Record<string, string> {
    return {
      ...(uid !== undefined ? { "X-Uid": String(uid) } : {}),
      ...(this.apiKey ? { apikey: this.apiKey } : {}),
      ...extra,
    };
  }

  protected async request(method: string, path: string, body?: unknown, uid?: string): Promise<Response> {
    return fetch(`${this.baseUrl}${path}`, {
      method,
      headers: this.headers(uid, body !== undefined ? { "Content-Type": "application/json" } : undefined),
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
  }

  /** Read the body once; non-2xx throws this.error() with the {"detail": ...} message when present. */
  protected async json<T>(res: Response, what: string): Promise<T> {
    const text = await res.text();
    if (!res.ok) {
      let detail = text;
      try {
        const parsed = JSON.parse(text) as { detail?: string };
        if (parsed && typeof parsed.detail === "string") detail = parsed.detail;
      } catch {
        /* keep the raw body */
      }
      throw this.error(detail || `${what} (HTTP ${res.status})`, res.status);
    }
    return (text ? JSON.parse(text) : {}) as T;
  }
}
