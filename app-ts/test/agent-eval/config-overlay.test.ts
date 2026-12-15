import { afterEach, describe, expect, it } from "vitest";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfigFiles } from "../../src/config/loader.js";

/**
 * 验证评测栈的 app-ts 配置覆盖层：非敏感项走 config.yaml，
 * 不再依赖 POSTGRES__SSL / LLM__MODEL / EMBEDDING__MODEL 等环境变量。
 */

const root = join(import.meta.dirname, "..", "..");
const tempDirs: string[] = [];

const SECRETS: Record<string, string> = {
  POSTGRES__PASSWORD: "test-pg",
  MONGO__URI: "mongodb://test",
  MINIO__ACCESS_KEY: "test-minio",
  MINIO__SECRET_KEY: "test-minio-secret",
  AI_GATEWAY__API_KEY: "test-gateway",
  APISIX_CONSUMER_KEY: "test-consumer",
  CONTENT_MCP__API_KEY: "test-mcp",
};

// 如果宿主机/CI 恰好设置了这些 env，会覆盖 YAML；测试期间清掉并恢复。
const NON_SECRET_ENV_KEYS = [
  "POSTGRES__SSL",
  "POSTGRES__HOST",
  "POSTGRES__PORT",
  "POSTGRES__DATABASE",
  "POSTGRES__USER",
  "SERVER__TLS__ENABLED",
  "LOG__DIR",
  "REDIS__URL",
  "MINIO__ENDPOINT",
  "MINIO__SECURE",
  "MINIO__BUCKET",
  "AI_GATEWAY__BASE_URL",
  "LLM__MODEL",
  "LLM__QUIZ_MODEL",
  "EMBEDDING__MODEL",
  "EMBEDDING__DIMENSION",
  "RERANK__ENABLED",
  "OCR__ENABLED",
  "APP_CLOUD__BASE_URL",
  "APP_AUTH__BASE_URL",
  "APP_USER_SETTINGS__BASE_URL",
  "CONTENT_MCP__URL",
  "APP_QUIZ__BASE_URL",
  "APP_PAY__BASE_URL",
  "SANDBOX__ENABLED",
  "SANDBOX__BASE_URL",
  "USER_MCP__ENABLED",
  "EXTERNAL_MCP__ENABLED",
  "AI_TASKS__ENABLED",
];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("app-ts eval config overlay", () => {
  it("default.yaml + app-ts.eval.yaml 合并后覆盖非敏感默认值", () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-eval-config-"));
    tempDirs.push(dir);
    mkdirSync(join(dir, "config"), { recursive: true });
    copyFileSync(join(root, "config", "default.yaml"), join(dir, "config", "default.yaml"));
    copyFileSync(join(root, "test", "agent-eval", "docker", "app-ts.eval.yaml"), join(dir, "config", "config.yaml"));

    const saved = new Map<string, string | undefined>();
    for (const [key, value] of Object.entries(SECRETS)) {
      saved.set(key, process.env[key]);
      process.env[key] = value;
    }
    for (const key of NON_SECRET_ENV_KEYS) {
      saved.set(key, process.env[key]);
      delete process.env[key];
    }

    try {
      const loaded = loadConfigFiles(join(dir, "config"));
      const value = loaded.value as Record<string, any>;
      expect(value.server.tls.enabled).toBe(false);
      expect(value.log.dir).toBe("/app/logs");
      expect(value.redis.url).toBe("redis://redis:6379/0");
      expect(value.postgres.host).toBe("postgres");
      expect(value.postgres.port).toBe(5432);
      expect(value.postgres.database).toBe("mind_base_ts");
      expect(value.postgres.user).toBe("mindbase");
      expect(value.postgres.ssl).toBe(false);
      expect(value.minio.endpoint).toBe("https://minio:9000");
      expect(value.minio.secure).toBe(true);
      expect(value.minio.bucket).toBe("drive-videos");
      expect(value.aiGateway.baseUrl).toBe("http://ai-gateway:8080/v1");
      expect(value.llm.model).toBe("deepseek-v4.1-flash");
      expect(value.llm.quizModel).toBe("deepseek-v4.1-flash");
      expect(value.academic.enabled).toBe(false);
      expect(value.agent.plan.enabled).toBe(false);
      expect(value.embedding.model).toBe("bge-m3");
      expect(value.embedding.dimension).toBe(1024);
      expect(value.rerank.enabled).toBe(false);
      expect(value.ocr.enabled).toBe(false);
      expect(value.appCloud.baseUrl).toBe("http://app-cloud:8007");
      expect(value.appAuth.baseUrl).toBe("http://127.0.0.1:1");
      expect(value.appUserSettings.baseUrl).toBe("http://127.0.0.1:1");
      expect(value.contentMcp.url).toBe("http://app-content-mcp:8019/mcp");
      expect(value.appQuiz.baseUrl).toBe("http://content-gw:8080/internal/quiz");
      expect(value.appPay.baseUrl).toBe("http://127.0.0.1:1/internal/pay");
      expect(value.sandbox.enabled).toBe(true);
      expect(value.sandbox.baseUrl).toBe("http://app-sandbox:8017");
      expect(value.userMcp.enabled).toBe(false);
      expect(value.externalMcp.enabled).toBe(false);
      expect(value.aiTasks.enabled).toBe(false);
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});
