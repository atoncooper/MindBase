import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";

/** agent-eval compose：默认 sandbox/storage；--profile app 启动独立 app-ts。 */
const root = join(import.meta.dirname, "..", "..");
const composePath = join(root, "test", "agent-eval", "docker-compose.yml");
const compose = readFileSync(composePath, "utf8");
const composeDoc = parse(compose) as { services: Record<string, { environment?: Record<string, string> }> };
const overlayPath = join(root, "test", "agent-eval", "docker", "app-ts.eval.yaml");
const overlay = parse(readFileSync(overlayPath, "utf8")) as Record<string, any>;
const modelPath = join(root, "test", "agent-eval", "docker", "model.json");
const model = JSON.parse(readFileSync(modelPath, "utf8")) as { default: string; models: Array<{ id: string }> };

describe("agent-eval docker compose", () => {
  it("自包含：不 include 根 compose、不读 .env、不包含外部网关", () => {
    expect(compose).not.toMatch(/^include:/m);
    expect(compose).not.toContain("env_file");
    expect(compose).not.toContain("../../../.env");
    expect(compose).not.toMatch(/^  (apisix|higress|openresty|nginx):/m);
    expect(compose).not.toContain("gateway.yml");
  });

  it("默认 sandbox + 存储，app-ts 在 app profile", () => {
    for (const name of ["app-sandbox", "opensandbox-server", "mysql", "minio"]) {
      expect(compose).toContain("  " + name + ":");
    }
    for (const name of ["app-ts", "app-cloud", "app-content", "app-content-mcp", "content-gw", "ai-gateway"]) {
      expect(compose).toContain("  " + name + ":");
    }
    expect(compose).toContain('profiles: ["app"]');
    expect(compose).not.toContain("minio-init");
  });

  it("app-ts HTTP 18000，非敏感配置走 YAML 覆盖层", () => {
    expect(compose).toContain("127.0.0.1:18000:8000");
    expect(compose).toContain("./docker/model.json:/app/config/model.json:ro");
    expect(compose).toContain("./docker/app-ts.eval.yaml:/app/config/config.yaml:ro");
    expect(compose).toContain("opencode_go_key.txt");

    expect(overlay.server.tls.enabled).toBe(false);
    expect(overlay.log.dir).toBe("/app/logs");
    expect(overlay.postgres.ssl).toBe(false);
    expect(overlay.aiGateway.baseUrl).toBe("http://ai-gateway:8080/v1");
    expect(overlay.llm.model).toBe("deepseek-v4.1-flash");
    expect(overlay.llm.quizModel).toBe("deepseek-v4.1-flash");
    expect(overlay.embedding.model).toBe("bge-m3");
    expect(overlay.embedding.dimension).toBe(1024);
    expect(overlay.rerank.enabled).toBe(false);
    expect(overlay.ocr.enabled).toBe(false);
    expect(overlay.appCloud.baseUrl).toBe("http://app-cloud:8007");
    expect(overlay.appQuiz.baseUrl).toBe("http://content-gw:8080/internal/quiz");
    expect(overlay.sandbox.enabled).toBe(true);
    expect(overlay.sandbox.baseUrl).toBe("http://app-sandbox:8017");
    expect(overlay.userMcp.enabled).toBe(false);
    expect(overlay.externalMcp.enabled).toBe(false);
    expect(overlay.aiTasks.enabled).toBe(false);
  });

  it("app-ts env 只保留密钥/连接串，非敏感项不得回到 env", () => {
    const env = composeDoc.services["app-ts"]?.environment ?? {};
    expect(env.APP_TS_ENV_DISABLED, "必须禁用镜像内 app-ts/.env，否则生产值会覆盖 YAML").toBe("1");
    for (const key of [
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
    ]) {
      expect(env[key], "非敏感配置不应写在 env：" + key).toBeUndefined();
    }
    for (const key of [
      "APISIX_CONSUMER_KEY",
      "INTERNAL__API_KEY",
      "POSTGRES__PASSWORD",
      "MONGO__URI",
      "MINIO__ACCESS_KEY",
      "MINIO__SECRET_KEY",
      "AI_GATEWAY__API_KEY",
      "CONTENT_MCP__API_KEY",
      "SANDBOX__API_KEY",
    ]) {
      expect(env[key], "密钥/连接串应保留在 env：" + key).toBeTruthy();
    }
  });

  it("app-ts .env.example 只列密钥/连接串", () => {
    const envExample = readFileSync(join(root, ".env.example"), "utf8");
    const assignments = envExample
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith("#"));
    for (const key of ["AI_GATEWAY__BASE_URL", "MINIO__ENDPOINT", "MINIO__BUCKET", "POSTGRES__SSL"]) {
      expect(assignments.some((line) => line.startsWith(key + "=")), "非敏感配置不应出现在 .env.example：" + key).toBe(false);
    }
    for (const key of [
      "AI_GATEWAY__API_KEY",
      "APISIX_CONSUMER_KEY",
      "MONGO__URI",
      "POSTGRES__PASSWORD",
      "MINIO__ACCESS_KEY",
      "MINIO__SECRET_KEY",
      "CONTENT_MCP__API_KEY",
    ]) {
      expect(assignments.some((line) => line.startsWith(key + "=")), "缺少密钥/连接串示例：" + key).toBe(true);
    }
  });

  it("模型目录默认 deepseek-v4.1-flash", () => {
    expect(model.default).toBe("deepseek-v4.1-flash");
    expect(model.models.map((item) => item.id)).toContain("deepseek-v4.1-flash");
  });

  it("只暴露 sandbox / app-ts / MinIO / 代理 / content-gw 端口", () => {
    const portLines = compose.split("\n").filter((line) => /^\s+ports:/.test(line));
    expect(portLines).toHaveLength(5);
    expect(compose).toContain("127.0.0.1:18017:8017");
    expect(compose).toContain("127.0.0.1:19000:9000");
    expect(compose).toContain("127.0.0.1:18000:8000");
    expect(compose).toContain("127.0.0.1:18080:8080");
    expect(compose).toContain("127.0.0.1:18019:8080");
  });

  it("content-gw 替 APISIX 注入 X-Internal-Key，MCP 不再直连 app-content", () => {
    expect(compose).toContain("CONTENTMCP__UPSTREAM__BASE_URL: http://content-gw:8080");
    expect(compose).toContain("CONTENT_INTERNAL_KEY: eval-internal-key");
    expect(compose).toContain("./docker/content-gw.mjs:/app/content-gw.mjs:ro");
    expect(overlay.appQuiz.baseUrl).toBe("http://content-gw:8080/internal/quiz");
  });
});
