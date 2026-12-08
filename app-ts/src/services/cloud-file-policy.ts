/**
 * Policy for files the AI may persist into the user's cloud drive.
 *
 * User requirement (2026-12): generated code/HTML/text is allowed; logs and
 * executable binaries are NOT. This module is the single source of truth for
 * every AI cloud-persistence path (cloud_save_code tool, research workspace
 * uploads, sandbox experiment artifact archiving).
 */

export class CloudFilePolicyError extends Error {
  readonly code = "forbidden_file";
  constructor(message: string) {
    super(message);
    this.name = "CloudFilePolicyError";
  }
}

/** Extensions the code-persistence tool may write (reviewed text/code only). */
export const CODE_FILE_EXTENSIONS: ReadonlySet<string> = new Set([
  "html", "htm", "css", "scss", "sass", "less",
  "js", "mjs", "cjs", "jsx", "ts", "tsx", "vue", "svelte",
  "py", "pyi", "java", "kt", "kts", "go", "rs", "c", "cc", "cpp", "cxx", "h", "hpp", "cs",
  "php", "rb", "swift", "scala", "lua", "r",
  "sql", "json", "jsonc", "json5", "yaml", "yml", "xml", "svg", "toml", "ini", "cfg", "conf",
  "md", "markdown", "mdx", "txt", "csv", "tsv", "ipynb",
]);

/** Never persist these: native/bytecode/packaged executables and shells. */
export const EXECUTABLE_EXTENSIONS: ReadonlySet<string> = new Set([
  "exe", "dll", "so", "dylib", "bin", "o", "obj", "a", "lib",
  "class", "jar", "war", "ear", "apk", "aab", "ipa", "app", "dmg", "iso", "msi", "deb", "rpm",
  "com", "scr", "bat", "cmd", "ps1", "sh", "bash", "zsh", "fish", "pyc", "pyo", "wasm",
]);

const EXECUTABLE_MIME_RE =
  /(x-msdownload|x-executable|x-sharedlib|x-mach-binary|vnd\.microsoft\.portable-executable|java-archive|x-msdos-program|x-apple-diskimage|x-deb|x-rpm)/i;

const MIME_BY_EXT: Record<string, string> = {
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  cjs: "text/javascript; charset=utf-8",
  ts: "text/plain; charset=utf-8",
  tsx: "text/plain; charset=utf-8",
  jsx: "text/plain; charset=utf-8",
  json: "application/json; charset=utf-8",
  ipynb: "application/x-ipynb+json",
  svg: "image/svg+xml",
  md: "text/markdown; charset=utf-8",
  markdown: "text/markdown; charset=utf-8",
  csv: "text/csv; charset=utf-8",
  sql: "application/sql; charset=utf-8",
  yaml: "application/yaml; charset=utf-8",
  yml: "application/yaml; charset=utf-8",
  xml: "application/xml; charset=utf-8",
};

/** Lower-cased final extension, or "" for extension-less names. */
export function extensionOf(name: string): string {
  const base = name.trim().toLowerCase();
  const index = base.lastIndexOf(".");
  if (index <= 0 || index === base.length - 1) return "";
  return base.slice(index + 1);
}

/** Basic filename safety shared by every cloud write. */
export function unsafeNameReason(name: string): string | undefined {
  const trimmed = name.trim();
  if (trimmed === "") return "文件名不能为空";
  if (trimmed.length > 160) return "文件名过长（最多 160 字符）";
  if (/[\/\u0000-\u001f:]/.test(trimmed)) return "文件名不能包含路径分隔符或控制字符";
  if (trimmed === "." || trimmed === "..") return "文件名不合法";
  if (/^\.+$/.test(trimmed)) return "文件名不合法";
  return undefined;
}

/**
 * Log files are explicitly out of scope for cloud persistence (logs stay in the
 * run record / log system). Guard the common shapes without rejecting normal
 * code names such as "catalog.html" or "dialog.js".
 */
export function isLogLikeFileName(name: string): boolean {
  const base = name.trim().toLowerCase();
  if (base.endsWith(".log")) return true;
  if (base === "stdout.log" || base === "stderr.log") return true;
  if (/\.(txt|text)$/.test(base) && /(^|[._-])(log|logs|stdout|stderr)([._-]|$)/.test(base)) return true;
  if (/(^|[._-])(stdout|stderr)([._-]|$)/.test(base) && /\.(txt|text|out|err)$/.test(base)) return true;
  return false;
}

export function isExecutableFileName(name: string, mimeType?: string): boolean {
  if (EXECUTABLE_EXTENSIONS.has(extensionOf(name))) return true;
  return typeof mimeType === "string" && EXECUTABLE_MIME_RE.test(mimeType);
}

/** Reject logs/executables for every AI-initiated cloud write (code tool, research folders). */
export function assertCloudFileAllowed(name: string, mimeType?: string): void {
  const unsafe = unsafeNameReason(name);
  if (unsafe) throw new CloudFilePolicyError(unsafe);
  if (isLogLikeFileName(name)) {
    throw new CloudFilePolicyError("日志文件（.log / stdout / stderr 等）不允许保存到云盘；日志仅保留在运行记录/日志系统中。");
  }
  if (isExecutableFileName(name, mimeType)) {
    throw new CloudFilePolicyError("可执行文件（exe/dll/so/jar/sh/bat/ps1 等）不允许通过 AI 持久化到云盘。");
  }
}

/** Infer a text MIME type when the caller did not supply one. */
export function mimeTypeForCode(name: string): string {
  return MIME_BY_EXT[extensionOf(name)] ?? "text/plain; charset=utf-8";
}

/**
 * Validate one code-persistence payload and return UTF-8 bytes + MIME type.
 * Rejects: unsafe names, logs, executables, non-code extensions, binary data,
 * oversized bodies.
 */
export function validateCodeFile(
  name: string,
  content: string,
  maxBytes = 5 * 1024 * 1024,
): { name: string; bytes: Uint8Array; mimeType: string } {
  assertCloudFileAllowed(name);
  const ext = extensionOf(name);
  if (!CODE_FILE_EXTENSIONS.has(ext)) {
    throw new CloudFilePolicyError(
      "不支持的文件类型：仅允许代码/网页/配置/文本类扩展名（html、css、js、ts、py、java、go、json、md 等）。",
    );
  }
  if (content.includes("\u0000")) {
    throw new CloudFilePolicyError("文件内容包含二进制数据，不能作为代码/文本保存。");
  }
  if (["txt", "md", "markdown"].includes(ext) && looksLikeLogContent(content)) {
    throw new CloudFilePolicyError("内容看起来是日志输出，日志不允许保存到云盘；请只保存代码/文档。");
  }
  const safetyIssues = scanCodeContent(name, content);
  if (safetyIssues.length > 0) {
    throw new CloudFilePolicyError("内容安全扫描未通过：" + safetyIssues.join("；") + "。请改为静态、无外链的实现。");
  }
  const bytes = new TextEncoder().encode(content);
  if (bytes.byteLength === 0) throw new CloudFilePolicyError("文件内容不能为空");
  if (bytes.byteLength > maxBytes) {
    throw new CloudFilePolicyError("文件超过 " + Math.round(maxBytes / 1024 / 1024) + "MB 上限，未保存。");
  }
  return { name: name.trim(), bytes, mimeType: mimeTypeForCode(name) };
}


/** Magic-byte sniffing for extension-less native/bytecode payloads. */
export function looksLikeExecutableBinary(data: Uint8Array): boolean {
  if (data.length < 4) return false;
  const b = (i: number): number => data[i] ?? 0;
  // ELF
  if (b(0) === 0x7f && b(1) === 0x45 && b(2) === 0x4c && b(3) === 0x46) return true;
  // PE / DOS MZ
  if (b(0) === 0x4d && b(1) === 0x5a) return true;
  // Mach-O (32/64, both endiannesses) and fat binary
  if ((b(0) === 0xfe && b(1) === 0xed && b(2) === 0xfa && (b(3) === 0xce || b(3) === 0xcf))) return true;
  if ((b(0) === 0xcf && b(1) === 0xfa && b(2) === 0xed && b(3) === 0xfe)) return true;
  if ((b(0) === 0xca && b(1) === 0xfe && b(2) === 0xba && b(3) === 0xbe)) return true;
  // Java class
  if (b(0) === 0xca && b(1) === 0xfe && b(2) === 0xba && b(3) === 0xbe) return true;
  // WebAssembly
  if (b(0) === 0x00 && b(1) === 0x61 && b(2) === 0x73 && b(3) === 0x6d) return true;
  return false;
}

/** Throwing wrapper used by research workspace uploads (bytes available). */
export function assertCloudBytesAllowed(name: string, data: Uint8Array, mimeType?: string): void {
  assertCloudFileAllowed(name, mimeType);
  if (looksLikeExecutableBinary(data)) {
    throw new CloudFilePolicyError("可执行二进制文件不允许通过 AI 持久化到云盘。");
  }
}


/** Heuristic: does this text look like machine log output rather than prose/code? */
export function looksLikeLogContent(content: string): boolean {
  const lines = content.split(/\r?\n/).filter((line) => line.trim() !== "");
  if (lines.length < 3) return false;
  const logLine = /^\s*(?:\[[^\]]*\]\s*)?(?:\d{4}[-/]\d{2}[-/]\d{2}[ T])?\d{2}:\d{2}:\d{2}(?:[.,]\d{1,3})?\s+(?:TRACE|DEBUG|INFO|WARN(?:ING)?|ERROR|FATAL)\b/i;
  let matches = 0;
  for (const line of lines) if (logLine.test(line)) matches += 1;
  return matches >= 3;
}

/**
 * Lightweight content safety scan for files AI persists to the cloud.
 * Static HTML/SVG/CSS is allowed; active content, external resource loads,
 * forms/password fields and javascript: URLs are rejected so a prompt-injected
 * payload cannot be stored as a phishing/beacon page and then opened by the user.
 */
export function scanCodeContent(name: string, content: string): string[] {
  const ext = extensionOf(name);
  const issues: string[] = [];
  if (ext === "html" || ext === "htm" || ext === "xhtml" || ext === "svg") {
    if (/<script\b/i.test(content)) issues.push("包含 script 标签");
    if (/<(?:iframe|frame|frameset|object|embed)\b/i.test(content)) issues.push("包含内嵌/嵌入内容");
    if (/<form\b/i.test(content)) issues.push("包含表单（可能用于钓鱼）");
    if (/<input[^>]+type\s*=\s*["']?password/i.test(content)) issues.push("包含密码输入框");
    if (/<meta[^>]+http-equiv\s*=\s*["']?refresh/i.test(content)) issues.push("包含 meta refresh 自动跳转");
    if (/\son[a-z]+\s*=/i.test(content)) issues.push("包含内联事件处理器");
    if (/javascript\s*:/i.test(content)) issues.push("包含 javascript: URL");
    if (/<(?:img|source|video|audio|link|script|iframe|embed|object)\b[^>]*(?:src|href|srcset)\s*=\s*["']?\s*(?:https?:|\/\/)/i.test(content)) {
      issues.push("包含外部资源加载");
    }
    if (/<a\b[^>]*href\s*=\s*["']?\s*(?:https?:|\/\/)/i.test(content)) issues.push("包含外部链接");
    if (/url\(\s*["']?\s*(?:https?:|\/\/)/i.test(content)) issues.push("CSS 引用外部资源");
    if (/@import\s+(?:url\()?\s*["']?\s*(?:https?:|\/\/)/i.test(content)) issues.push("CSS @import 外部资源");
    if (/<foreignObject\b/i.test(content)) issues.push("SVG foreignObject 可能嵌入 HTML");
  } else if (ext === "css") {
    if (/url\(\s*["']?\s*(?:https?:|\/\/)/i.test(content)) issues.push("CSS 引用外部资源");
    if (/@import\s+(?:url\()?\s*["']?\s*(?:https?:|\/\/)/i.test(content)) issues.push("CSS @import 外部资源");
  }
  return issues;
}
