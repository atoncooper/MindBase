import { describe, it, expect } from "vitest";
import { Client } from "minio";
import { connectMinio, parseMinioEndpoint, type MinioConnection } from "../../src/infra/minio.js";
import type { AppConfig } from "../../src/config/index.js";

const baseConfig = (over: Partial<AppConfig["minio"]> = {}): AppConfig["minio"] => ({
  endpoint: "http://minio:9000",
  publicEndpoint: "",
  accessKey: "access",
  secretKey: "secret",
  bucket: "mindbase",
  secure: false,
  ...over,
});

/**
 * infra/minio: empty endpoint = storage disabled (null → degraded consumers);
 * the minio-js contract needs host-only endPoint + separate port, so the
 * endpoint parsing must strip scheme and split the port.
 */
describe("infra minio endpoint parsing", () => {
  it("splits scheme + port into the minio-js endPoint contract", () => {
    expect(parseMinioEndpoint("http://minio:9000")).toEqual({ endPoint: "minio", port: 9000, secure: false });
    expect(parseMinioEndpoint("https://minio.example.com:9443")).toEqual({
      endPoint: "minio.example.com",
      port: 9443,
      secure: true,
    });
    // bare endpoints (no scheme) are accepted, port optional
    expect(parseMinioEndpoint("minio:9000")).toEqual({ endPoint: "minio", port: 9000, secure: false });
    expect(parseMinioEndpoint("minio")).toEqual({ endPoint: "minio", secure: false });
    // explicit secure flag wins even over an http:// endpoint
    expect(parseMinioEndpoint("http://minio:9000", true)).toEqual({ endPoint: "minio", port: 9000, secure: true });
  });

  it("returns null when no endpoint is configured", () => {
    expect(connectMinio(baseConfig({ endpoint: "" }))).toBeNull();
    expect(connectMinio(baseConfig({ endpoint: "   " }))).toBeNull();
  });

  it("returns null (degraded) instead of throwing on an invalid endpoint", () => {
    expect(connectMinio(baseConfig({ endpoint: "http://" }))).toBeNull();
  });

  it("builds a connection carrying bucket/publicEndpoint/secure", () => {
    const conn = connectMinio(baseConfig({ publicEndpoint: "https://cdn.example.com/" }));
    expect(conn).not.toBeNull();
    expect(conn).toBeTypeOf("object");
    expect((conn as MinioConnection).client).toBeInstanceOf(Client);
    expect((conn as MinioConnection).bucket).toBe("mindbase");
    expect((conn as MinioConnection).publicEndpoint).toBe("https://cdn.example.com");
    expect((conn as MinioConnection).secure).toBe(false);
  });

  it("treats an https:// endpoint as TLS even when secure=false", () => {
    const conn = connectMinio(baseConfig({ endpoint: "https://minio.example.com:9443", secure: false }));
    expect(conn?.secure).toBe(true);
  });
});
