import { describe, it, expect } from "vitest";
import { connectRedis, connectRedisPair } from "../../src/infra/redis.js";

/**
 * infra/redis: empty URL means "Redis not configured" and must degrade to the
 * in-memory fallback (null) without throwing or opening a socket. Successful
 * connections are covered by runtime smoke checks (needs a live Redis).
 */
describe("infra redis connections", () => {
  it("returns null for an empty/blank URL (memory fallback)", async () => {
    await expect(connectRedis("")).resolves.toBeNull();
    await expect(connectRedis("   ")).resolves.toBeNull();
  });

  it("returns a null pair for an empty/blank URL", async () => {
    await expect(connectRedisPair("")).resolves.toBeNull();
    await expect(connectRedisPair("   ")).resolves.toBeNull();
  });
});
