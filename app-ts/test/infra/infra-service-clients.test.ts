import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { config } from "../../src/config/index.js";
import { AppCloudClient } from "../../src/clients/app-cloud-client.js";
import { AppQuizClient } from "../../src/clients/app-quiz-client.js";
import { AppUserAuthClient } from "../../src/clients/app-user-auth-client.js";
import { AppUserSettingsMcpClient } from "../../src/clients/app-user-settings-mcp-client.js";
import { DisabledOcr, GatewayVisionOcr } from "../../src/doc-parser/ocr.js";
import { configureMembershipResolver, resetMembershipCache, resolveTier } from "../../src/utils/membership.js";
import {
  appAuthClientOptions,
  appCloudClientOptions,
  appPayClientOptions,
  appQuizClientOptions,
  appUserSettingsClientOptions,
  appUserSettingsMcpClientOptions,
  createAppCloudClientFromConfig,
  createAppQuizClientFromConfig,
  createAppUserAuthClientFromConfig,
  createAppUserSettingsMcpClientFromConfig,
  createOcrClientFromConfig,
  ocrClientOptions,
  sandboxClientOptions,
} from "../../src/infra/service-clients.js";

/**
 * Offline tests for the internal-service connection factories: every factory
 * must mirror its config section (baseUrl / apiKey / timeout), and the client
 * factories must inject those values instead of the clients reading config.
 */

const saved = {
  appAuth: { ...config.appAuth },
  appUserSettings: { ...config.appUserSettings },
  appCloud: { ...config.appCloud },
  appQuiz: { ...config.appQuiz },
  appPay: { ...config.appPay },
  sandbox: { ...config.sandbox },
  ocr: { ...config.ocr },
  userMcp: { ...config.userMcp },
};

afterEach(() => {
  configureMembershipResolver(null);
  resetMembershipCache();
  Object.assign(config.appAuth, saved.appAuth);
  Object.assign(config.appUserSettings, saved.appUserSettings);
  Object.assign(config.appCloud, saved.appCloud);
  Object.assign(config.appQuiz, saved.appQuiz);
  Object.assign(config.appPay, saved.appPay);
  Object.assign(config.sandbox, saved.sandbox);
  Object.assign(config.ocr, saved.ocr);
  Object.assign(config.userMcp, saved.userMcp);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

interface CapturedCall {
  url: string;
  init?: RequestInit;
}

function stubFetch(body: unknown, status = 200): CapturedCall[] {
  const calls: CapturedCall[] = [];
  const impl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    return new Response(body === undefined ? null : JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  });
  vi.stubGlobal("fetch", impl);
  return calls;
}

function header(call: CapturedCall | undefined, name: string): string | null {
  return new Headers(call?.init?.headers).get(name);
}

describe("connection option factories mirror config", () => {
  it("app-cloud / app-quiz", () => {
    expect(appCloudClientOptions()).toEqual({
      baseUrl: config.appCloud.baseUrl,
      apiKey: config.appCloud.apiKey,
      timeoutMs: config.appCloud.timeoutMs,
    });
    expect(appQuizClientOptions()).toEqual({
      baseUrl: config.appQuiz.baseUrl,
      apiKey: config.appQuiz.apiKey,
      timeoutMs: config.appQuiz.timeoutMs,
    });
  });

  it("app-user auth carries both listeners (auth + settings)", () => {
    expect(appAuthClientOptions()).toEqual({
      baseUrl: config.appAuth.baseUrl,
      apiKey: config.appAuth.apiKey,
      timeoutMs: config.appAuth.timeoutMs,
      settingsBaseUrl: config.appUserSettings.baseUrl,
      settingsApiKey: config.appUserSettings.apiKey,
      settingsTimeoutMs: config.appUserSettings.timeoutMs,
    });
    expect(appUserSettingsClientOptions()).toEqual({
      baseUrl: config.appUserSettings.baseUrl,
      apiKey: config.appUserSettings.apiKey,
      timeoutMs: config.appUserSettings.timeoutMs,
    });
  });

  it("app-user settings MCP options add the connection-cache TTL", () => {
    expect(appUserSettingsMcpClientOptions()).toEqual({
      ...appUserSettingsClientOptions(),
      cacheTtlMs: config.userMcp.cacheTtlMs,
    });
  });

  it("app-pay / sandbox", () => {
    expect(appPayClientOptions()).toEqual({
      baseUrl: config.appPay.baseUrl,
      apiKey: config.appPay.apiKey,
      timeoutMs: config.appPay.timeoutMs,
      cacheTtlMs: config.appPay.cacheTtlMs,
      failureCacheTtlMs: config.appPay.failureCacheTtlMs,
    });
    expect(sandboxClientOptions()).toEqual({
      enabled: config.sandbox.enabled,
      baseUrl: config.sandbox.baseUrl,
      apiKey: config.sandbox.apiKey,
      timeoutMs: config.sandbox.timeoutMs,
      pollIntervalMs: config.sandbox.pollIntervalMs,
    });
  });

  it("OCR options mirror config.ocr", () => {
    expect(ocrClientOptions()).toEqual({
      model: config.ocr.model,
      prompt: config.ocr.prompt,
      timeoutMs: config.ocr.timeoutMs,
      maxImageBytes: config.ocr.maxImageBytes,
    });
  });
});

describe("client factories inject the configured transport", () => {
  it("createAppCloudClientFromConfig wires config.appCloud.baseUrl/timeoutMs", async () => {
    config.appCloud.baseUrl = "http://cloud.factory.test:9999/";
    config.appCloud.apiKey = "factory-cloud-key";
    const calls = stubFetch({ upload_uuid: "u", available: false, stale: false, model: "", summary: null });

    const client = createAppCloudClientFromConfig();
    expect(client).toBeInstanceOf(AppCloudClient);
    await client.getSummary("7", "upload-1");

    expect(calls[0]?.url).toBe("http://cloud.factory.test:9999/internal/cloud/summary?uid=7&upload_uuid=upload-1");
    expect(header(calls[0], "apikey")).toBe("factory-cloud-key");
    expect(calls[0]?.init?.signal).toBeInstanceOf(AbortSignal);
  });

  it("createAppQuizClientFromConfig wires config.appQuiz.baseUrl/timeoutMs", async () => {
    config.appQuiz.baseUrl = "http://quiz.factory.test:9998";
    config.appQuiz.apiKey = "factory-quiz-key";
    const calls = stubFetch({});

    const client = createAppQuizClientFromConfig();
    expect(client).toBeInstanceOf(AppQuizClient);
    await client.quotaPeek("7", "generate");

    expect(calls[0]?.url).toBe("http://quiz.factory.test:9998/quota/peek");
    expect(header(calls[0], "apikey")).toBe("factory-quiz-key");
    expect(calls[0]?.init?.signal).toBeInstanceOf(AbortSignal);
  });

  it("createAppUserAuthClientFromConfig wires the auth listener (settings face built too)", async () => {
    config.appAuth.baseUrl = "http://auth.factory.test:8006/";
    config.appAuth.apiKey = "factory-auth-key";
    config.appUserSettings.baseUrl = "http://settings.factory.test:8015";
    const calls = stubFetch({ email: "a@example.com" });

    const client = createAppUserAuthClientFromConfig();
    expect(client).toBeInstanceOf(AppUserAuthClient);
    await expect(client.getUserEmail("7")).resolves.toBe("a@example.com");

    expect(calls[0]?.url).toBe("http://auth.factory.test:8006/internal/auth/user/7");
    expect(header(calls[0], "apikey")).toBe("factory-auth-key");
  });

  it("createAppUserSettingsMcpClientFromConfig wires baseUrl + cache TTL", async () => {
    config.appUserSettings.baseUrl = "http://settings.factory.test:8015/";
    config.appUserSettings.apiKey = "factory-settings-key";
    config.userMcp.cacheTtlMs = 60_000;
    const calls = stubFetch({ enabled: true, servers: [] });

    const client = createAppUserSettingsMcpClientFromConfig();
    expect(client).toBeInstanceOf(AppUserSettingsMcpClient);
    await client.servers("9");
    await client.servers("9"); // cached for cacheTtlMs

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("http://settings.factory.test:8015/internal/settings/mcp/9");
    expect(header(calls[0], "apikey")).toBe("factory-settings-key");
  });

  it("membership resolver accepts the injected app-pay options (container wiring)", async () => {
    configureMembershipResolver({
      baseUrl: "http://pay.factory.test:9443/internal/pay",
      apiKey: "injected-pay-key",
      timeoutMs: 2000,
      cacheTtlMs: 60_000,
      failureCacheTtlMs: 10_000,
    });
    const calls = stubFetch({ uid: 77, tier: "VIP", active: true, expireAt: null });

    await expect(resolveTier("77")).resolves.toBe("vip");
    expect(calls[0]?.url).toBe("http://pay.factory.test:9443/internal/pay/membership/77");
    expect(header(calls[0], "apikey")).toBe("injected-pay-key");
  });

  it("createOcrClientFromConfig respects config.ocr.enabled", () => {
    config.ocr.enabled = false;
    expect(createOcrClientFromConfig()).toBeInstanceOf(DisabledOcr);

    config.ocr.enabled = true;
    const ocr = createOcrClientFromConfig();
    expect(ocr).toBeInstanceOf(GatewayVisionOcr);
    expect(ocr.enabled).toBe(true);
  });
});
