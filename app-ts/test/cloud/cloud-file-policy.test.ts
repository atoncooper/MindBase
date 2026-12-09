import { describe, expect, it } from "vitest";
import {
  CloudFilePolicyError,
  assertCloudFileAllowed,
  isExecutableFileName,
  isLogLikeFileName,
  validateCodeFile,
} from "../../src/services/cloud-file-policy.js";

describe("cloud file policy", () => {
  it("allows reviewed code/text extensions", () => {
    for (const name of ["index.html", "style.css", "app.js", "main.py", "main.go", "data.json", "README.md", "query.sql"]) {
      expect(() => assertCloudFileAllowed(name)).not.toThrow();
      expect(validateCodeFile(name, "hello").name).toBe(name);
    }
  });

  it("rejects logs in every common shape", () => {
    for (const name of ["run.log", "stdout.log", "stderr.txt", "worker-logs.txt", "task.log.txt"]) {
      expect(isLogLikeFileName(name)).toBe(true);
      expect(() => assertCloudFileAllowed(name)).toThrow(CloudFilePolicyError);
    }
    expect(isLogLikeFileName("catalog.html")).toBe(false);
    expect(isLogLikeFileName("dialog.js")).toBe(false);
    expect(isLogLikeFileName("log-viewer.ts")).toBe(false);
  });

  it("rejects executables and scripts", () => {
    for (const name of ["a.exe", "lib.dll", "lib.so", "run.sh", "run.bat", "run.ps1", "a.jar", "a.class", "mod.wasm", "tool.pyc"]) {
      expect(isExecutableFileName(name)).toBe(true);
      expect(() => assertCloudFileAllowed(name)).toThrow(/可执行文件/);
    }
    expect(isExecutableFileName("report.html")).toBe(false);
  });

  it("rejects unsafe names, binary content, unknown extensions and oversize files", () => {
    expect(() => assertCloudFileAllowed("../secret.html")).toThrow();
    expect(() => assertCloudFileAllowed("dir/file.html")).toThrow();
    expect(() => validateCodeFile("a.bin", "MZ")).toThrow();
    expect(() => validateCodeFile("a.html", "x\u0000y")).toThrow(/二进制/);
    expect(() => validateCodeFile("a.html", "x".repeat(10), 5)).toThrow(/上限/);
  });
});
