import type { Chunk, ChunkContentType } from "./types.js";
import { config } from "../config/index.js";

/**
 * Semantic chunker: outline headings locates section boundaries, blank-line
 * paragraphs are the base unit, overlong paragraphs fall back to heading lines
 * or sentence windows; adjacent short paragraphs are greedily merged up to
 * target_size.
 *
 * Markdown structures that lose their meaning when cut (fenced code blocks,
 * tables, list blocks) are extracted as protected segments BEFORE paragraph /
 * sentence splitting. A protected segment is never cut by a paragraph or
 * sentence rule; when it alone exceeds max_size it is split on line boundaries
 * (tables repeat their header row, code blocks are re-wrapped in their fence),
 * which keeps every resulting chunk syntactically self-contained.
 */
export interface ChunkOptions {
  targetSize?: number;
  minSize?: number;
  maxSize?: number;
  overlap?: number;
}

type ProtectedKind = "code" | "table" | "list";

/**
 * One fragment of the source text. Protected fragments are emitted verbatim
 * (line trailing whitespace stripped) and bypass the paragraph/sentence rules;
 * unprotected fragments are normal prose and go through the semantic splitting.
 */
interface Segment {
  text: string;
  protected: boolean;
  kind?: ProtectedKind;
}

export class SemanticChunker {
  private readonly targetSize: number;
  private readonly minSize: number;
  private readonly maxSize: number;
  private readonly overlap: number;

  // Heading patterns: markdown # headings / Chinese-style chapter/section/part ordinal headings / fullwidth-bracket titles
  // Real headings only: Markdown headings, Chinese chapter lines, bracketed
  // titles. Numbered lists ("1. ...") are deliberately excluded — treating them
  // as headings fragments lists and pollutes sectionTitle/contentType.
  private static readonly TITLE_PATTERN =
    /^(?:#{1,6}\s+.+|第[一二三四五六七八九十百千0-9]+[章节篇回部].*|【[^】]{1,50}】)\s*$/u;

  /** Fenced code opener: up to 3 leading spaces, 3+ backticks or tildes (info string allowed). */
  private static readonly FENCE_OPEN_PATTERN = /^ {0,3}(`{3,}|~{3,})/u;

  /** Fenced code closer: a bare fence line of the same character, at least as long as the opener. */
  private static readonly FENCE_CLOSE_PATTERN = /^ {0,3}(`{3,}|~{3,})\s*$/u;

  /** Markdown list item: bullet/ordered marker followed by content. */
  private static readonly LIST_ITEM_PATTERN = /^(\s*)(?:[-*+]|\d{1,3}[.)])\s+\S/u;

  /** Markdown table separator row (e.g. `|---|:---:|`). */
  private static readonly TABLE_SEPARATOR_PATTERN = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/u;

  constructor(opts: ChunkOptions = {}) {
    this.targetSize = opts.targetSize ?? config.chunk.targetSize;
    this.minSize = opts.minSize ?? config.chunk.minSize;
    this.maxSize = opts.maxSize ?? config.chunk.maxSize;
    this.overlap = opts.overlap ?? config.chunk.overlap;
  }

  chunk(
    text: string,
    videoTitle = "",
    pageTitle: string | null = null,
    outline: string | null = null,
  ): Chunk[] {
    const normalized = text.replace(/\r\n?/gu, "\n");
    if (normalized.trim().length === 0) return [];

    const segments = this.splitIntoSegments(normalized, outline ?? undefined);
    const merged = this.mergeAndSplitSegments(segments);
    const sectionPaths = this.computeSectionPaths(merged);

    return merged.map((body, i) => {
      const sectionTitle = this.detectSectionTitle(body);
      const contentType = this.detectContentType(body, i === 0, pageTitle);
      return {
        displayText: body,
        embeddingText: this.buildEmbeddingText(body, videoTitle, pageTitle, sectionTitle),
        sectionTitle,
        sectionPath: sectionPaths[i] ?? "",
        contentType,
      };
    });
  }

  // ---------- section heading path ----------

  /** Markdown heading depth, Chinese chapter/section, or bracketed heading. */
  private static headingAt(line: string): { depth: number; title: string } | null {
    const trimmed = line.trim();
    if (trimmed.length === 0) return null;
    const markdown = /^(#{1,6})\s+(.+?)\s*#*\s*$/u.exec(trimmed);
    if (markdown) {
      return { depth: markdown[1].length, title: markdown[2].trim().slice(0, 120) };
    }
    const chinese = /^第[一二三四五六七八九十百千0-9]+([章节篇回部]).*$/u.exec(trimmed);
    if (chinese) {
      return { depth: chinese[1] === "节" ? 2 : 1, title: trimmed.slice(0, 120) };
    }
    if (/^【[^】]{1,50}】\s*$/u.test(trimmed)) {
      return { depth: 2, title: trimmed.slice(0, 120) };
    }
    return null;
  }

  /**
   * Derive a heading path per final chunk in document order. Headings inside
   * fenced code blocks are ignored; chunks without a heading inherit the
   * preceding path so every chunk belongs to the active section.
   */
  private computeSectionPaths(bodies: string[]): string[] {
    const stack: Array<{ depth: number; title: string }> = [];
    const paths: string[] = [];
    for (const body of bodies) {
      let fence: { char: string; length: number } | null = null;
      for (const rawLine of body.split("\n")) {
        if (fence) {
          if (SemanticChunker.isFenceClose(rawLine, fence)) fence = null;
          continue;
        }
        const open = SemanticChunker.fenceStart(rawLine);
        if (open) {
          fence = open;
          continue;
        }
        const heading = SemanticChunker.headingAt(rawLine);
        if (!heading) continue;
        while (stack.length > 0 && stack[stack.length - 1].depth >= heading.depth) {
          stack.pop();
        }
        stack.push(heading);
      }
      paths.push(stack.map((item) => item.title).join(" > "));
    }
    return paths;
  }

  // ---------- phase 1: protected blocks + prose preprocessing ----------

  /**
   * Split the raw document into ordered protected blocks (code/table/list) and
   * prose fragments, then run the semantic boundary splitting on prose only.
   * Protected blocks keep their original text so internal line structure (code
   * indentation, table alignment, list nesting) is not normalized away.
   */
  private splitIntoSegments(text: string, outline?: string): Segment[] {
    const blocks = this.extractProtectedBlocks(text);
    const segments: Segment[] = [];
    for (const block of blocks) {
      if (block.protected) {
        segments.push(block);
        continue;
      }
      const cleaned = this.preprocessProse(block.text);
      if (cleaned.length === 0) continue;
      for (const part of this.splitProse(cleaned, outline)) {
        segments.push({ text: part, protected: false });
      }
    }
    return segments;
  }

  /** Scan the raw text once, emitting protected Markdown blocks and prose runs in source order. */
  private extractProtectedBlocks(text: string): Segment[] {
    const lines = text.split("\n");
    const segments: Segment[] = [];
    let prose: string[] = [];

    const flushProse = (): void => {
      if (prose.length > 0) {
        segments.push({ text: prose.join("\n"), protected: false });
        prose = [];
      }
    };
    const pushProtected = (block: string[], kind: ProtectedKind): void => {
      const cleaned = this.sanitizeProtectedBlock(block);
      if (cleaned.length > 0) segments.push({ text: cleaned, protected: true, kind });
    };

    let i = 0;
    while (i < lines.length) {
      const line = lines[i];

      // Fenced code block: consume through the matching closing fence (or EOF).
      const fence = SemanticChunker.fenceStart(line);
      if (fence) {
        flushProse();
        const block = [line];
        let j = i + 1;
        while (j < lines.length) {
          block.push(lines[j]);
          const closed = SemanticChunker.isFenceClose(lines[j], fence);
          j += 1;
          if (closed) break;
        }
        pushProtected(block, "code");
        i = j;
        continue;
      }

      // Markdown table: pipe-bounded rows, or a header row followed by a
      // separator row (pipes may be omitted at the edges in the latter form).
      const tableShape = SemanticChunker.tableShapeAt(lines, i);
      if (tableShape !== null) {
        flushProse();
        const block = [line];
        let j = i + 1;
        while (j < lines.length && SemanticChunker.isTableContinuation(lines[j], tableShape.bounded)) {
          block.push(lines[j]);
          j += 1;
        }
        pushProtected(block, "table");
        i = j;
        continue;
      }

      // Continuous list block: items, nested items and indented continuation lines.
      if (SemanticChunker.listIndent(line) !== null) {
        flushProse();
        const collected = this.collectListBlock(lines, i);
        pushProtected(collected.block, "list");
        i = collected.next;
        continue;
      }

      prose.push(line);
      i += 1;
    }
    flushProse();
    return segments;
  }

  private collectListBlock(lines: string[], start: number): { block: string[]; next: number } {
    const block: string[] = [lines[start]];
    let i = start + 1;
    while (i < lines.length) {
      const line = lines[i];
      if (SemanticChunker.listIndent(line) !== null || /^\s+\S/u.test(line)) {
        block.push(line);
        i += 1;
        continue;
      }
      if (line.trim().length === 0) {
        let j = i + 1;
        while (j < lines.length && lines[j].trim().length === 0) j += 1;
        const next = j < lines.length ? lines[j] : null;
        if (next !== null && (SemanticChunker.listIndent(next) !== null || /^\s+\S/u.test(next))) {
          block.push("");
          i = j;
          continue;
        }
      }
      break;
    }
    return { block, next: i };
  }

  /** Keep protected content intact: strip trailing whitespace and collapse outer/duplicate blank lines only. */
  private sanitizeProtectedBlock(lines: string[]): string {
    const cleaned = lines.map((line) => line.replace(/[ \t]+$/u, ""));
    while (cleaned.length > 0 && cleaned[0].trim().length === 0) cleaned.shift();
    while (cleaned.length > 0 && cleaned[cleaned.length - 1].trim().length === 0) cleaned.pop();
    const out: string[] = [];
    for (const line of cleaned) {
      if (line.trim().length === 0 && out.length > 0 && out[out.length - 1].trim().length === 0) continue;
      out.push(line);
    }
    return out.join("\n");
  }

  private static fenceStart(line: string): { char: string; length: number } | null {
    const match = SemanticChunker.FENCE_OPEN_PATTERN.exec(line);
    if (!match) return null;
    const marker = match[1];
    return { char: marker[0], length: marker.length };
  }

  private static isFenceClose(line: string, fence: { char: string; length: number }): boolean {
    const match = SemanticChunker.FENCE_CLOSE_PATTERN.exec(line);
    if (!match) return false;
    const marker = match[1];
    return marker[0] === fence.char && marker.length >= fence.length;
  }

  private static pipeCount(line: string): number {
    return (line.match(/\|/gu)?.length ?? 0);
  }

  private static isTableSeparator(line: string): boolean {
    return SemanticChunker.TABLE_SEPARATOR_PATTERN.test(line);
  }

  /**
   * Table start detection at one line: either a header row followed by a
   * separator row (GFM allows edge pipes to be omitted), or two consecutive
   * pipe-bounded rows (both starting with a pipe). Returns whether the block is
   * pipe-bounded so continuation rows can be matched consistently.
   */
  private static tableShapeAt(lines: string[], index: number): { bounded: boolean } | null {
    if (index + 1 >= lines.length) return null;
    const current = lines[index];
    const next = lines[index + 1];
    const currentBounded = current.trim().startsWith("|");
    const nextBounded = next.trim().startsWith("|");
    if (SemanticChunker.isTableSeparator(next) && SemanticChunker.pipeCount(current) >= 1) {
      return { bounded: currentBounded && nextBounded };
    }
    if (currentBounded && nextBounded) {
      return { bounded: true };
    }
    return null;
  }

  private static isTableContinuation(line: string, bounded: boolean): boolean {
    const trimmed = line.trim();
    if (trimmed.length === 0) return false;
    return bounded ? trimmed.startsWith("|") : SemanticChunker.pipeCount(line) >= 1;
  }

  private static listIndent(line: string): number | null {
    const match = SemanticChunker.LIST_ITEM_PATTERN.exec(line);
    return match ? match[1].length : null;
  }

  // ---------- phase 2: prose semantic boundary splitting ----------

  private preprocessProse(text: string): string {
    return text
      .split("\n")
      .map((l) => l.replace(/[ \t\u3000]+/gu, " ").trim())
      .join("\n")
      .replace(/\n{3,}/gu, "\n\n")
      .trim();
  }

  private splitProse(text: string, outline?: string): string[] {
    // 1) outline headings locate boundaries
    if (outline) {
      const outlineTitles = outline
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l.length >= 2 && l.length <= 60);
      const anchors: Array<{ pos: number; title: string }> = [];
      for (const t of outlineTitles) {
        const pos = text.indexOf(t);
        if (pos > 0) anchors.push({ pos, title: t });
      }
      if (anchors.length >= 2) {
        anchors.sort((a, b) => a.pos - b.pos);
        const parts: string[] = [];
        parts.push(text.slice(0, anchors[0].pos).trim());
        for (let i = 0; i < anchors.length; i++) {
          const start = anchors[i].pos;
          const end = i + 1 < anchors.length ? anchors[i + 1].pos : text.length;
          const seg = text.slice(start, end).trim();
          if (seg) parts.push(seg);
        }
        return parts.filter((p) => p.length > 0);
      }
    }

    // 2) blank-line paragraphs
    const paragraphs = text.split(/\n{2,}/u).map((p) => p.trim()).filter((p) => p.length > 0);
    if (paragraphs.length <= 1) {
      // 3) in-paragraph heading patterns
      const byTitle = this.splitByTitleLines(text);
      if (byTitle.length > 1) return byTitle;
      // 4) sentences
      return this.splitToSentences(text);
    }
    // When paragraphs are still overlong, split further by headings/sentences
    const result: string[] = [];
    for (const p of paragraphs) {
      if (p.length <= this.maxSize) {
        result.push(p);
      } else {
        result.push(...(this.splitByTitleLines(p).length > 1 ? this.splitByTitleLines(p) : this.splitToSentences(p)));
      }
    }
    return result;
  }

  private splitByTitleLines(text: string): string[] {
    const lines = text.split("\n");
    const parts: string[] = [];
    let current: string[] = [];
    for (const line of lines) {
      if (current.length > 0 && SemanticChunker.TITLE_PATTERN.test(line.trim())) {
        const seg = current.join("\n").trim();
        if (seg) parts.push(seg);
        current = [line];
      } else {
        current.push(line);
      }
    }
    const last = current.join("\n").trim();
    if (last) parts.push(last);
    return parts;
  }

  private splitToSentences(text: string): string[] {
    // Split sentences on CJK/ASCII sentence-ending punctuation (keeping the punctuation)
    const sentences: string[] = [];
    let buf = "";
    for (const ch of text) {
      buf += ch;
      if ("。！？.!?".includes(ch)) {
        sentences.push(buf);
        buf = "";
      }
    }
    if (buf.trim()) sentences.push(buf);
    return sentences.map((s) => s.trim()).filter((s) => s.length > 0);
  }

  // ---------- phase 3: merging and overlong splitting ----------

  private mergeAndSplitSegments(segments: Segment[]): string[] {
    const chunks: string[] = [];
    let buf = "";
    const flush = (): void => {
      if (buf.trim()) chunks.push(buf.trim());
      buf = "";
    };
    for (const seg of segments) {
      if (seg.text.length > this.maxSize) {
        flush();
        chunks.push(...(seg.protected ? this.splitProtectedBlock(seg) : this.splitLongText(seg.text)));
        continue;
      }
      if (buf.length + seg.text.length + 1 > this.targetSize && buf) {
        flush();
        buf = seg.text;
      } else {
        buf = buf ? `${buf}\n${seg.text}` : seg.text;
      }
    }
    flush();
    // Merge an overly short trailing chunk into the previous one
    if (chunks.length >= 2 && chunks[chunks.length - 1].length < this.minSize) {
      const last = chunks.pop() as string;
      chunks[chunks.length - 1] = `${chunks[chunks.length - 1]}\n${last}`.slice(0, (this.maxSize * 1.2) | 0);
    }
    return chunks;
  }

  /**
   * Split an overlong protected block on LINE boundaries only (never by
   * sentence): code keeps its fence around every part, a table repeats its
   * header row, a list starts every part at an item boundary.
   */
  private splitProtectedBlock(segment: Segment): string[] {
    const lines = segment.text.split("\n");
    if (segment.kind === "code") return this.splitCodeBlock(lines);
    if (segment.kind === "table") return this.splitTableBlock(lines);
    return this.groupLines(lines, this.maxSize).map((group) => group.join("\n"));
  }

  private splitCodeBlock(lines: string[]): string[] {
    const fence = SemanticChunker.fenceStart(lines[0] ?? "");
    if (!fence) return this.groupLines(lines, this.maxSize).map((group) => group.join("\n"));
    const closed = lines.length > 1 && SemanticChunker.isFenceClose(lines[lines.length - 1], fence);
    const openLine = lines[0];
    const closeLine = closed ? lines[lines.length - 1] : fence.char.repeat(Math.max(3, fence.length));
    const body = closed ? lines.slice(1, lines.length - 1) : lines.slice(1);
    const budget = Math.max(1, this.maxSize - openLine.length - closeLine.length - 2);
    const groups = this.groupLines(body, budget);
    if (groups.length === 0) return [[openLine, closeLine].join("\n")];
    return groups.map((group) => [openLine, ...group, closeLine].join("\n"));
  }

  private splitTableBlock(lines: string[]): string[] {
    const headerCount = lines.length >= 2 && SemanticChunker.isTableSeparator(lines[1]) ? 2 : 1;
    const header = lines.slice(0, headerCount);
    const body = lines.slice(headerCount);
    const groups = this.groupLines(body, Math.max(1, this.maxSize - header.join("\n").length - 1));
    if (groups.length === 0) return [lines.join("\n")];
    return groups.map((group) => [...header, ...group].join("\n"));
  }

  /** Group lines into parts no longer than `budget` characters; an oversized single line forms its own part. */
  private groupLines(lines: string[], budget: number): string[][] {
    const groups: string[][] = [];
    let current: string[] = [];
    let length = 0;
    for (const line of lines) {
      const nextLength = current.length === 0 ? line.length : length + 1 + line.length;
      if (current.length > 0 && nextLength > budget) {
        groups.push(current);
        current = [line];
        length = line.length;
        continue;
      }
      current.push(line);
      length = nextLength;
    }
    if (current.length > 0) groups.push(current);
    return groups;
  }

  private splitLongText(text: string): string[] {
    const sentences = this.splitToSentences(text);
    const chunks: string[] = [];
    let buf = "";
    for (const s of sentences) {
      if (buf.length + s.length > this.maxSize && buf.trim()) {
        chunks.push(buf.trim());
        // overlap: back up by the tail of overlap characters
        buf = buf.length > this.overlap ? buf.slice(-this.overlap) : "";
      }
      buf += s;
    }
    if (buf.trim()) chunks.push(buf.trim());
    return chunks;
  }

  // ---------- metadata ----------

  private detectSectionTitle(body: string): string {
    const firstLine = body.split("\n")[0].trim();
    if (SemanticChunker.TITLE_PATTERN.test(firstLine)) {
      return firstLine.replace(/^#{1,6}\s*/u, "").slice(0, 80);
    }
    return "";
  }

  private detectContentType(body: string, isFirst: boolean, pageTitle: string | null): ChunkContentType {
    const head = body.slice(0, 80);
    if (/^(总结|摘要|summary)\b/iu.test(head) || /本(视频|期|集)(主要|重点|核心)/u.test(head)) return "summary";
    if (isFirst && pageTitle) return "page_intro";
    if (SemanticChunker.TITLE_PATTERN.test(body.split("\n")[0].trim())) return "outline";
    return "content";
  }

  private buildEmbeddingText(
    body: string,
    videoTitle: string,
    pageTitle: string | null,
    sectionTitle: string,
  ): string {
    // Prefix page_title | video_title | section_title (deduplicated)
    const seen = new Set<string>();
    const parts: string[] = [];
    for (const t of [pageTitle ?? "", videoTitle, sectionTitle]) {
      const v = t.trim();
      if (v && !seen.has(v)) {
        seen.add(v);
        parts.push(v);
      }
    }
    const prefix = parts.join(" | ");
    return prefix ? `${prefix}\n${body}` : body;
  }
}
