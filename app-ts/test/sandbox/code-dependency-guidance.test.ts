import { describe, expect, it } from "vitest";
import type { CodeExecutionPort, CodeExecutionResult } from "../../src/tools/code/code-execution.js";
import {
  appendMissingDependencyGuidance,
  detectMissingDependency,
  missingDependencyGuidance,
} from "../../src/tools/code/dependency-guidance.js";
import { createRunCodeTool } from "../../src/tools/code/index.js";
import { createSandboxBashTool, createSandboxPwshTool } from "../../src/tools/code/shell.js";

const ctx = { uid: "7", chatSessionId: "s1", scope: {}, collector: {} } as never;

/** Port double returning a fixed terminal result (never reaches a real sandbox). */
function fixedPort(stderr: string, ok = false): CodeExecutionPort {
  return {
    async run(): Promise<CodeExecutionResult> {
      return {
        ok,
        stdout: ok ? "done" : "",
        stderr,
        sandboxAvailable: true,
        executionId: "exec-1",
        exitCode: ok ? 0 : 1,
      };
    },
  };
}

const REQUIRED_SENTENCE =
  "缺少依赖 pandas；运行期安装已禁用，已上报管理员评估；" +
  "请如实告知用户该任务无法在当前沙箱执行，不要伪造结果或反复重试安装。";

describe("detectMissingDependency", () => {
  it("解析 Python ModuleNotFoundError 的模块名", () => {
    const stderr = [
      "Traceback (most recent call last):",
      '  File "<stdin>", line 1, in <module>',
      "ModuleNotFoundError: No module named 'pandas'",
    ].join("\n");
    expect(detectMissingDependency(stderr)).toEqual({ module: "pandas", blockedInstall: false });
  });

  it("解析旧式 ImportError 与 node Cannot find module", () => {
    expect(detectMissingDependency("ImportError: No module named numpy")).toEqual({
      module: "numpy",
      blockedInstall: false,
    });
    expect(detectMissingDependency("Error: Cannot find module 'express'")).toEqual({
      module: "express",
      blockedInstall: false,
    });
  });

  it("识别被沙箱拦截的安装尝试（中文 shim 文案与 blocked-install 标记）", () => {
    expect(
      detectMissingDependency("pip: 运行期安装已禁用，安装尝试已记录到 /workspace/.sandbox/blocked-install.log"),
    ).toMatchObject({ blockedInstall: true });
    expect(detectMissingDependency("blocked_install: pip install numpy argv=[...]")).toMatchObject({
      blockedInstall: true,
    });
    expect(detectMissingDependency("npm install is disabled in this sandbox")).toMatchObject({
      blockedInstall: true,
    });
  });

  it("普通程序错误不误判（超时 / 语法 / 相对路径 import）", () => {
    expect(detectMissingDependency("")).toBeUndefined();
    expect(detectMissingDependency("SyntaxError: invalid syntax")).toBeUndefined();
    expect(detectMissingDependency("timeout after 120000ms")).toBeUndefined();
    expect(detectMissingDependency("Error: Cannot find module './local-helper'")).toBeUndefined();
  });
});

describe("missingDependencyGuidance", () => {
  it("按契约给出中文指引（含具体包名）", () => {
    const guidance = missingDependencyGuidance(
      "ModuleNotFoundError: No module named 'pandas'",
    );
    expect(guidance).toContain("【Smart Sandbox · 依赖缺失】");
    expect(guidance).toContain(REQUIRED_SENTENCE);
    expect(guidance).toContain("不要改用 pip / uv / ensurepip / npm");
  });

  it("只有安装被拦截、无法确定包名时也给出指引", () => {
    const guidance = missingDependencyGuidance("pip: 运行期安装已禁用");
    expect(guidance).toContain("缺少依赖（未能确定具体包名）");
    expect(guidance).toContain("运行期安装已禁用，已上报管理员评估");
  });

  it("无依赖信号时返回 undefined，append 不改动原文", () => {
    expect(missingDependencyGuidance("ValueError: boom")).toBeUndefined();
    expect(appendMissingDependencyGuidance("exit: failed", "ValueError: boom")).toBe("exit: failed");
  });
});

describe("run_code 依赖缺失指引", () => {
  it("stderr 命中依赖缺失时追加指引并抑制「加大 timeout 重试」建议", async () => {
    const tool = createRunCodeTool(
      fixedPort("ModuleNotFoundError: No module named 'pandas'"),
    );
    const output = String(await tool.execute({ language: "python", code: "import pandas" }, ctx));
    expect(output).toContain(REQUIRED_SENTENCE);
    expect(output).toContain("依赖缺失不属于可重试错误");
    expect(output).not.toContain("可用相同代码和更大 timeoutMs 重试");
  });

  it("普通失败仍保留原有重试提示（不误伤）", async () => {
    const tool = createRunCodeTool(fixedPort("ValueError: bad input"));
    const output = String(await tool.execute({ language: "python", code: "raise ValueError()" }, ctx));
    expect(output).not.toContain("【Smart Sandbox · 依赖缺失】");
    expect(output).toContain("可用相同代码和更大 timeoutMs 重试");
  });

  it("工具描述声明禁运行期安装与持久工作区", () => {
    const description = createRunCodeTool(fixedPort("")).description;
    expect(description).toContain("运行期包安装已被禁用");
    expect(description).toContain("只有管理员预置的包可 import");
    expect(description).toContain("/workspace 按用户持久");
    expect(description).toContain("/output");
    expect(description).toContain("MinIO");
  });
});

describe("sandbox_bash / sandbox_pwsh 依赖缺失指引", () => {
  it("安装被拦截时追加中文指引", async () => {
    const tool = createSandboxBashTool(
      fixedPort("pip: 运行期安装已禁用，blocked-install 已记录"),
    );
    const output = String(await tool.execute({ command: "pip install pandas" }, ctx));
    expect(output).toContain("【Smart Sandbox · 依赖缺失】");
    expect(output).toContain("运行期安装已禁用，已上报管理员评估");
  });

  it("pwsh 工具同样后处理，正常输出不追加指引", async () => {
    const pwsh = createSandboxPwshTool(
      fixedPort("ModuleNotFoundError: No module named 'numpy'"),
    );
    expect(String(await pwsh.execute({ command: "python -c 'import numpy'" }, ctx))).toContain(
      "缺少依赖 numpy",
    );
    const bash = createSandboxBashTool(fixedPort("", true));
    const plain = String(await bash.execute({ command: "echo hello" }, ctx));
    expect(plain).toBe("done");
    expect(plain).not.toContain("【Smart Sandbox · 依赖缺失】");
  });

  it("bash/pwsh 描述声明持久工作区与禁安装", () => {
    expect(createSandboxBashTool(fixedPort("")).description).toContain("运行期包安装已被禁用");
    expect(createSandboxBashTool(fixedPort("")).description).toContain("/workspace 按用户持久");
    expect(createSandboxPwshTool(fixedPort("")).description).toContain("运行期包安装已被禁用");
  });
});
