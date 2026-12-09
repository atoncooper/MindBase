import { describe, it, expect } from "vitest";
import { config } from "../../src/config/index.js";
import { connectMilvus, milvusClientConfig } from "../../src/infra/milvus.js";

/**
 * infra/milvus: the TLS/SNI mapping moved out of clients/milvus-client.ts into
 * the connection layer; empty address = not configured (null → degraded RAG).
 */
describe("infra milvus connection", () => {
  it("returns null when no address is configured", () => {
    expect(connectMilvus({ ...config.milvus, address: "" })).toBeNull();
  });

  it("maps TLS/SNI/database settings into the SDK client config", () => {
    const cfg = {
      ...config.milvus,
      address: "milvus:19530",
      database: "mind_base_ts",
      token: "",
      ssl: true,
      tlsRootCert: "/app/certs/dev-ca.crt",
      tlsServerName: "milvus",
    };
    const clientConfig = milvusClientConfig(cfg);
    expect(clientConfig.address).toBe("milvus:19530");
    expect(clientConfig.database).toBe("mind_base_ts");
    expect(clientConfig.token).toBeUndefined(); // empty token is omitted
    expect(clientConfig.ssl).toBe(true);
    expect(clientConfig.tls).toMatchObject({
      rootCertPath: "/app/certs/dev-ca.crt",
      serverName: "milvus",
    });
  });

  it("leaves TLS off when ssl=false", () => {
    const clientConfig = milvusClientConfig({ ...config.milvus, ssl: false, tlsRootCert: "/ca", tlsServerName: "x" });
    expect(clientConfig.ssl).toBe(false);
    expect(clientConfig.tls).toBeUndefined();
  });

  it("returns null (degraded) instead of throwing when TLS material is invalid", () => {
    const conn = connectMilvus({
      ...config.milvus,
      address: "milvus:19530",
      ssl: true,
      tlsRootCert: "/definitely/missing-ca.pem",
      tlsServerName: "milvus",
    });
    expect(conn).toBeNull();
  });
});
