/**
 * Internal service client wiring (infra connection layer).
 *
 * The composition root (bootstrap/container.ts) must not read `config.appAuth` /
 * `config.appUserSettings` / `config.appCloud` / `config.appQuiz` /
 * `config.appPay` / `config.sandbox` by hand: it calls the option factories
 * below (or the ready-made client factories) and injects the result into the
 * domain adapters. `src/clients/*` never read config themselves.
 *
 * Direction: infra may import clients (they are the consumers of these
 * connections); clients never import infra/service-clients.
 */
import { config } from "../config/index.js";
import type { InternalClientOptions } from "./http.js";
import { AppCloudClient } from "../clients/app-cloud-client.js";
import { AppQuizClient } from "../clients/app-quiz-client.js";
import {
  AppUserAuthClient,
  type AppUserAuthClientOptions,
} from "../clients/app-user-auth-client.js";
import {
  AppUserSettingsMcpClient,
  type AppUserSettingsMcpClientOptions,
} from "../clients/app-user-settings-mcp-client.js";
import {
  DisabledOcr,
  GatewayVisionOcr,
  type GatewayVisionOcrOptions,
  type OcrClient,
} from "../doc-parser/ocr.js";
import type { ModelCapabilityRegistry } from "../llm/model-capabilities.js";

// ---------------------------------------------------------------------------
// Connection option factories (one per configured service section)
// ---------------------------------------------------------------------------

/** app-user auth listener (8006): /internal/auth/* M2M face. */
export function appAuthClientOptions(): AppUserAuthClientOptions {
  return {
    baseUrl: config.appAuth.baseUrl,
    apiKey: config.appAuth.apiKey,
    timeoutMs: config.appAuth.timeoutMs,
    settingsBaseUrl: config.appUserSettings.baseUrl,
    settingsApiKey: config.appUserSettings.apiKey,
    settingsTimeoutMs: config.appUserSettings.timeoutMs,
  };
}

/** app-user settings listener (8015): Coding Plan M2M face. */
export function appUserSettingsClientOptions(): InternalClientOptions {
  return {
    baseUrl: config.appUserSettings.baseUrl,
    apiKey: config.appUserSettings.apiKey,
    timeoutMs: config.appUserSettings.timeoutMs,
  };
}

/** app-user settings M2M face for per-user MCP connections (+ its cache TTL). */
export function appUserSettingsMcpClientOptions(): AppUserSettingsMcpClientOptions {
  return {
    ...appUserSettingsClientOptions(),
    cacheTtlMs: config.userMcp.cacheTtlMs,
  };
}

/** app-cloud internal face (8007): cloud document intelligence / folders / files. */
export function appCloudClientOptions(): InternalClientOptions {
  return {
    baseUrl: config.appCloud.baseUrl,
    apiKey: config.appCloud.apiKey,
    timeoutMs: config.appCloud.timeoutMs,
  };
}

/** app-quiz internal storage face (APISIX key-auth /internal/quiz/*). */
export function appQuizClientOptions(): InternalClientOptions {
  return {
    baseUrl: config.appQuiz.baseUrl,
    apiKey: config.appQuiz.apiKey,
    timeoutMs: config.appQuiz.timeoutMs,
  };
}

/** app-pay membership lookup (APISIX key-auth /membership/{uid}) + cache knobs. */
export interface AppPayClientOptions {
  baseUrl: string;
  apiKey: string;
  timeoutMs: number;
  /** success-cache TTL (per-uid tier cache; caller applies jitter) */
  cacheTtlMs: number;
  /** short failure-cache TTL (fail-open free) */
  failureCacheTtlMs: number;
}

export function appPayClientOptions(): AppPayClientOptions {
  return {
    baseUrl: config.appPay.baseUrl,
    apiKey: config.appPay.apiKey,
    timeoutMs: config.appPay.timeoutMs,
    cacheTtlMs: config.appPay.cacheTtlMs,
    failureCacheTtlMs: config.appPay.failureCacheTtlMs,
  };
}

/** app-sandbox control plane (APISIX key-auth internal route). */
export interface SandboxClientOptions {
  enabled: boolean;
  baseUrl: string;
  apiKey: string;
  timeoutMs: number;
  pollIntervalMs: number;
}

export function sandboxClientOptions(): SandboxClientOptions {
  return {
    enabled: config.sandbox.enabled,
    baseUrl: config.sandbox.baseUrl,
    apiKey: config.sandbox.apiKey,
    timeoutMs: config.sandbox.timeoutMs,
    pollIntervalMs: config.sandbox.pollIntervalMs,
  };
}

/** Gateway vision-OCR settings (model/prompt/timeout/size cap). */
export function ocrClientOptions(): GatewayVisionOcrOptions {
  return {
    model: config.ocr.model,
    prompt: config.ocr.prompt,
    timeoutMs: config.ocr.timeoutMs,
    maxImageBytes: config.ocr.maxImageBytes,
  };
}

// ---------------------------------------------------------------------------
// Ready-made client factories (container-injectable)
// ---------------------------------------------------------------------------

export function createAppUserAuthClientFromConfig(): AppUserAuthClient {
  return new AppUserAuthClient(appAuthClientOptions());
}

export function createAppUserSettingsMcpClientFromConfig(): AppUserSettingsMcpClient {
  return new AppUserSettingsMcpClient(appUserSettingsMcpClientOptions());
}

export function createAppCloudClientFromConfig(): AppCloudClient {
  return new AppCloudClient(appCloudClientOptions());
}

export function createAppQuizClientFromConfig(): AppQuizClient {
  return new AppQuizClient(appQuizClientOptions());
}

/**
 * OCR client for image documents: gateway vision model when OCR is enabled,
 * the explicit-disabled port otherwise (same degradation the container used).
 */
export function createOcrClientFromConfig(capabilities?: ModelCapabilityRegistry): OcrClient {
  if (!config.ocr.enabled) return new DisabledOcr();
  return new GatewayVisionOcr({ ...ocrClientOptions(), ...(capabilities ? { capabilities } : {}) });
}
