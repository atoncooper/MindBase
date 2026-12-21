/** Pure helpers for exact cloud-drive search over chunk bodies. */

export interface LocatedMatch {
  index: number;
  length: number;
}

export interface GrepSnippet {
  snippet: string;
  line?: number;
}

export interface GrepMatchLine {
  line: number;
  snippet: string;
}

/** Escape LIKE wildcards/escape character for a parameterized ILIKE/LIKE pattern. */
export function escapeLikePattern(pattern: string): string {
  return pattern.replace(/[\\%_]/g, (char) => `\\${char}`);
}

function snippetAtLine(body: string, index: number, offsetLength: number, maxChars: number): GrepMatchLine {
  const limit = Math.max(40, Math.trunc(Number(maxChars) || 240));
  const lineStart = body.lastIndexOf("\n", Math.max(0, index - 1)) + 1;
  const rawEnd = body.indexOf("\n", index);
  const lineEnd = rawEnd < 0 ? body.length : rawEnd;
  const lineNumber = body.slice(0, index).split("\n").length;
  let lineText = body.slice(lineStart, lineEnd);
  const relative = index - lineStart;
  if (lineText.length > limit) {
    const start = Math.max(0, Math.min(relative - Math.floor(limit / 2), lineText.length - limit));
    const end = Math.min(lineText.length, start + limit);
    lineText = `${start > 0 ? "…" : ""}${lineText.slice(start, end)}${end < lineText.length ? "…" : ""}`;
  }
  const snippet = lineText.trim();
  return {
    snippet: snippet.length > 0 ? snippet : body.slice(index, index + Math.max(limit, offsetLength)).trim(),
    line: lineNumber,
  };
}

/** Validate a regex pattern using JavaScript syntax; returns an error message or null. */
export function validateGrepRegex(pattern: string): string | null {
  try {
    new RegExp(pattern, "i");
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/** Locate the first literal (case-insensitive) or regex match in a chunk body. */
export function locateGrepMatch(body: string, pattern: string, regex: boolean): LocatedMatch | null {
  if (pattern.length === 0) return null;
  if (regex) {
    try {
      const match = new RegExp(pattern, "i").exec(body);
      if (!match || match.index === undefined) return null;
      return { index: match.index, length: Math.max(1, match[0].length) };
    } catch {
      return null;
    }
  }
  const index = body.toLowerCase().indexOf(pattern.toLowerCase());
  if (index < 0) return null;
  return { index, length: pattern.length };
}

/** Extract the line containing the first match, bounded to maxChars. */
export function buildGrepSnippet(
  body: string,
  pattern: string,
  regex: boolean,
  maxChars: number,
): GrepSnippet {
  const match = locateGrepMatch(body, pattern, regex);
  const index = match?.index ?? 0;
  const result = snippetAtLine(body, index, match?.length ?? 0, maxChars);
  return { snippet: result.snippet, ...(match ? { line: result.line } : {}) };
}

/**
 * Collect up to `limit` matching lines/occurrences in a full document body.
 * Literal mode matches case-insensitively as a global literal regex; regex mode
 * uses the caller's pattern with global matching and guards zero-length matches.
 */
export function findGrepMatches(
  body: string,
  pattern: string,
  regex: boolean,
  limit: number,
  maxChars: number,
): GrepMatchLine[] {
  const cap = Math.max(0, Math.trunc(limit));
  if (cap === 0 || pattern.length === 0 || body.length === 0) return [];
  let expression: RegExp;
  try {
    const source = regex ? pattern : pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    expression = new RegExp(source, "gi");
  } catch {
    return [];
  }
  const out: GrepMatchLine[] = [];
  let match: RegExpExecArray | null;
  while (out.length < cap && (match = expression.exec(body)) !== null) {
    if (match[0].length === 0) {
      expression.lastIndex += 1;
      continue;
    }
    const located = snippetAtLine(body, match.index, match[0].length, maxChars);
    const last = out[out.length - 1];
    if (!last || last.line !== located.line) out.push({ line: located.line, snippet: located.snippet });
  }
  return out;
}
