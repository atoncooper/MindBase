/**
 * Smart Sandbox missing-dependency guidance.
 *
 * The hardened sandbox forbids runtime package installation (pip/pip3/uv/
 * ensurepip/npm/yarn …): installers are removed, install shims exit non-zero and
 * write /workspace/.sandbox/blocked-install.log, package-index egress is blocked
 * and site-packages is read-only. Only packages provisioned by an administrator
 * (read-only package layer) are importable. Every blocked install and every
 * stderr `ModuleNotFoundError` is aggregated into the admin "missing dependency"
 * workbench (app-go/app-sandbox/README.md).
 *
 * When an execution output carries such a marker the tool layer must append one
 * honest Chinese guidance block instead of letting the model retry installs or
 * pretend the code ran. This module is the single source of that wording; it is
 * pure (no I/O) so it can be unit-tested offline.
 */

/** Tool output heading that tells the model this failure class is not retryable. */
export const MISSING_DEPENDENCY_LABEL = "【Smart Sandbox · 依赖缺失】";

/** A missing-dependency signal extracted from an execution's stderr. */
export interface MissingDependencySignal {
  /** bare module name parsed from ModuleNotFoundError / No module named / node's Cannot find module */
  module?: string;
  /** true when stderr shows an install attempt that the sandbox blocked */
  blockedInstall: boolean;
}

/** Installer names that the sandbox ships shims for / blocks by egress policy. */
const INSTALLER_NAME = /\b(?:pip3?|uv|ensurepip|npm|yarn|pnpm)\b/i;

/** Wording an install shim or the control-plane wrapper uses for a blocked install. */
const BLOCK_WORD =
  /disabled|blocked|forbidden|denied|not allowed|not permitted|禁止|禁用|拦截|拒绝|无法安装|不能安装/i;

/** Explicit blocked-install markers (shim log path, contract wording). */
const BLOCKED_INSTALL_MARKERS: readonly RegExp[] = [
  /blocked[-_ ]?install/i,
  /\b(?:pip3?|uv|ensurepip|npm|yarn|pnpm)\b[^\n]{0,120}(?:disabled|blocked|forbidden|denied|not allowed|not permitted|禁止|禁用|拦截|拒绝)/i,
  /(?:disabled|blocked|forbidden|denied|not allowed|not permitted|禁止|禁用|拦截|拒绝)[^\n]{0,120}\b(?:pip3?|uv|ensurepip|npm|yarn|pnpm)\b/i,
  /运行期安装|安装已禁用|禁止安装|安装被拦截/,
  /package installation is (?:disabled|blocked|forbidden)/i,
];

/** Missing-module patterns, most specific first. */
const MODULE_PATTERNS: readonly RegExp[] = [
  /ModuleNotFoundError:\s*No module named\s+['"]([^'"\s]+)['"]/,
  /(?:ImportError|ModuleNotFoundError):\s*No module named\s+['"]?([A-Za-z0-9_][A-Za-z0-9_.\-]*)['"]?/,
  /Cannot find module\s+['"]([^'"]+)['"]/,
];

/** True when the module specifier is a real dependency (not a relative/absolute path). */
function isDependencySpecifier(name: string): boolean {
  return !name.startsWith(".") && !name.startsWith("/");
}

/**
 * Detect a missing dependency / blocked install from an execution's stderr.
 * Returns `undefined` for ordinary program errors (timeouts, syntax errors …).
 */
export function detectMissingDependency(stderr: string): MissingDependencySignal | undefined {
  if (!stderr) return undefined;

  let blockedInstall = false;
  for (const marker of BLOCKED_INSTALL_MARKERS) {
    if (marker.test(stderr)) {
      blockedInstall = true;
      break;
    }
  }
  if (!blockedInstall && INSTALLER_NAME.test(stderr) && BLOCK_WORD.test(stderr)) {
    blockedInstall = true;
  }

  let module: string | undefined;
  for (const pattern of MODULE_PATTERNS) {
    const match = pattern.exec(stderr);
    const candidate = match?.[1];
    if (candidate && isDependencySpecifier(candidate)) {
      module = candidate;
      break;
    }
  }

  if (!blockedInstall && !module) return undefined;
  return { ...(module !== undefined ? { module } : {}), blockedInstall };
}

/**
 * The guidance block appended to run_code / sandbox_bash / sandbox_pwsh output.
 * `undefined` when the output carries no missing-dependency signal.
 */
export function missingDependencyGuidance(stderr: string): string | undefined {
  const signal = detectMissingDependency(stderr);
  if (!signal) return undefined;
  const target =
    signal.module !== undefined ? `缺少依赖 ${signal.module}` : "缺少依赖（未能确定具体包名）";
  return (
    MISSING_DEPENDENCY_LABEL +
    target +
    "；运行期安装已禁用，已上报管理员评估；" +
    "请如实告知用户该任务无法在当前沙箱执行，不要伪造结果或反复重试安装。\n" +
    "不要改用 pip / uv / ensurepip / npm 等安装依赖（安装尝试会被沙箱拦截并计入管理员缺失依赖统计），" +
    "也不要声称代码已成功运行。"
  );
}

/** Append the guidance block to a tool text result when the stderr signals it. */
export function appendMissingDependencyGuidance(text: string, stderr: string): string {
  const guidance = missingDependencyGuidance(stderr);
  return guidance ? text + "\n\n" + guidance : text;
}
