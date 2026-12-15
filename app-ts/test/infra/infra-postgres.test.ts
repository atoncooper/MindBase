import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { config } from "../../src/config/index.js";
import {
  closePostgres,
  connectPostgres,
  postgresSslConfig,
  type PostgresConnection,
} from "../../src/infra/postgres.js";

/**
 * infra/postgres: the config→node-postgres TLS mapping lives here (and only
 * here) so every Pool in the process shares one trust model. Bad configuration
 * degrades to null instead of crashing startup; close never throws.
 */

const tmpDirs: string[] = [];

function fakeCaFile(contents = "-----BEGIN CERTIFICATE-----\nDEVCA\n-----END CERTIFICATE-----\n"): string {
  const dir = mkdtempSync(join(tmpdir(), "mb-postgres-"));
  tmpDirs.push(dir);
  const file = join(dir, "dev-ca.crt");
  writeFileSync(file, contents, "utf8");
  return file;
}

afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

describe("postgresSslConfig — config → pg ssl mapping", () => {
  it("ssl disabled → false (plaintext; the hostssl-only server rejects it)", () => {
    expect(postgresSslConfig({ ...config.postgres, ssl: false })).toBe(false);
    // the CA is irrelevant when TLS is off — never read the file
    expect(postgresSslConfig({ ...config.postgres, ssl: false, tlsRootCert: "/does/not/exist.pem" })).toBe(false);
  });

  it("ssl enabled reads the CA bundle and pins the SNI/SAN", () => {
    const caPath = fakeCaFile();
    const ssl = postgresSslConfig({
      ...config.postgres,
      ssl: true,
      tlsRootCert: caPath,
      tlsServerName: "postgres",
    });
    expect(ssl).toMatchObject({ servername: "postgres", rejectUnauthorized: true });
    expect(typeof (ssl as { ca?: string }).ca).toBe("string");
    expect((ssl as { ca?: string }).ca).toContain("BEGIN CERTIFICATE");
  });

  it("ssl enabled without CA falls back to system roots (still verifies the server)", () => {
    expect(
      postgresSslConfig({ ...config.postgres, ssl: true, tlsRootCert: "", tlsServerName: "" }),
    ).toEqual({ rejectUnauthorized: true });
  });

  it("tolerates YAML/env string booleans (placeholders yield strings)", () => {
    expect(postgresSslConfig({ ...config.postgres, ssl: "false" as unknown as boolean })).toBe(false);
    expect(
      postgresSslConfig({ ...config.postgres, ssl: "true" as unknown as boolean, tlsRootCert: "", tlsServerName: "" }),
    ).toMatchObject({ rejectUnauthorized: true });
  });
});

describe("connectPostgres — degraded, never throws", () => {
  it("no host → null", () => {
    expect(connectPostgres({ ...config.postgres, host: "" })).toBeNull();
    expect(connectPostgres({ ...config.postgres, host: "   " })).toBeNull();
  });

  it("missing CA material → null (logged, not thrown)", () => {
    expect(
      connectPostgres({ ...config.postgres, host: "postgres", ssl: true, tlsRootCert: "/nope/dev-ca.crt" }),
    ).toBeNull();
  });

  it("builds a lazy pool (no dial) and closes it", async () => {
    const connection = connectPostgres({
      ...config.postgres,
      host: "127.0.0.1",
      port: 1,
      ssl: false,
      poolMax: 2,
    });
    expect(connection).not.toBeNull();
    await expect(closePostgres(connection)).resolves.toBeUndefined();
  });

  it("closePostgres(null) is a no-op", async () => {
    await expect(closePostgres(null)).resolves.toBeUndefined();
  });

  it("closePostgres never throws on an already closed pool", async () => {
    const connection = {
      pool: {
        end: async () => {
          throw new Error("pool already closed");
        },
      },
    } as unknown as PostgresConnection;
    await expect(closePostgres(connection)).resolves.toBeUndefined();
  });
});
