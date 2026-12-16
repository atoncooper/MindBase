"use client";

import Link from "next/link";
import { FileText, RotateCcw, Search } from "lucide-react";
import type { ChatScopeSource } from "@/lib/chat-stream";

/** One cloud-drive file referenced by the active retrieval scope. */
export interface RetrievalScopeFile {
  uploadUuid: string;
  title?: string;
}

export interface RetrievalScopeBarProps {
  /** Effective file scope the next question will use. */
  source: ChatScopeSource;
  /** Files the scope is limited to (explicit files or inherited sources). */
  files: RetrievalScopeFile[];
  /** True when the user explicitly cleared the file restriction for this session. */
  overrideActive: boolean;
  /** True when file-level scope comes from the /chat?upload_uuid= entry. */
  pinnedFile: boolean;
  /** Clear the file restriction: later questions are not file-limited and do not inherit sources. */
  onClearFileScope: () => void;
  /** Clear the explicit no-file-scope override and return to the default scope. */
  onRestoreDefault: () => void;
}

/** Display name for one scoped file: title when known, short uuid otherwise. */
function fileDisplayName(file: RetrievalScopeFile): string {
  const title = file.title?.trim();
  if (title) return title;
  const uploadUuid = file.uploadUuid.trim();
  return uploadUuid.length > 8 ? `${uploadUuid.slice(0, 8)}…` : uploadUuid;
}

function fileSummary(files: RetrievalScopeFile[]): string {
  return files.map(fileDisplayName).join("、");
}

/**
 * Compact file-scope indicator shown above the composer. Default chat is a
 * general-purpose agent and renders no scope bar; the bar only appears when
 * files are explicitly selected, inherited from the previous answer, or the
 * user explicitly cleared a file restriction.
 */
export function RetrievalScopeBar({
  source,
  files,
  overrideActive,
  pinnedFile,
  onClearFileScope,
  onRestoreDefault,
}: RetrievalScopeBarProps) {
  const restricted = source !== "all";
  const labels = fileSummary(files);
  const restoreLabel = pinnedFile ? "恢复仅检索该文件" : "恢复自动沿用";
  const restoreTitle = pinnedFile
    ? "恢复仅检索该文件"
    : "恢复自动沿用上轮来源文件";
  const clearTitle =
    source === "inherited"
      ? "取消文件限定，不再沿用上轮来源，由助手按问题自行选择工具"
      : "取消文件限定，后续提问不再仅检索这些文件";

  // Default general-agent chat has no file scope at all: do not render a bar
  // that could be read as "search scope = all cloud files".
  if (!restricted && !overrideActive && !pinnedFile) return null;

  return (
    <div
      role="group"
      aria-label="文件范围"
      data-scope-source={source}
      className={`mb-2 flex flex-wrap items-center gap-x-2 gap-y-1 rounded-xl border px-3 py-1.5 text-[12px] ${
        restricted
          ? "border-accent/20 bg-accent-soft text-foreground"
          : "border-border-subtle bg-surface text-secondary"
      }`}
    >
      {source === "explicit" && (
        <>
          <FileText className="h-3.5 w-3.5 shrink-0 text-accent" aria-hidden="true" />
          <span
            className="min-w-0 flex-1 truncate"
            title={`云盘检索仅限 ${files.length} 个文件${labels ? `：${labels}` : ""}`}
          >
            云盘检索仅限 {files.length} 个文件{labels ? `：${labels}` : ""}
          </span>
          <button
            type="button"
            onClick={onClearFileScope}
            className="btn-pill btn-ghost h-6 shrink-0 px-2 text-[11px]"
            aria-label="取消文件限定"
            title={clearTitle}
          >
            不限文件
          </button>
        </>
      )}

      {source === "inherited" && (
        <>
          <RotateCcw className="h-3.5 w-3.5 shrink-0 text-accent" aria-hidden="true" />
          <span
            className="min-w-0 flex-1 truncate"
            title={`下一问云盘检索沿用上轮来源的 ${files.length} 个文件${labels ? `：${labels}` : ""}`}
          >
            下一问云盘检索沿用上轮来源的 {files.length} 个文件{labels ? `：${labels}` : ""}
          </span>
          <button
            type="button"
            onClick={onClearFileScope}
            className="btn-pill btn-ghost h-6 shrink-0 px-2 text-[11px]"
            aria-label="取消文件限定"
            title={clearTitle}
          >
            不限文件
          </button>
        </>
      )}

      {source === "all" && (
        <>
          <Search className="h-3.5 w-3.5 shrink-0 text-tertiary" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate" title="文件限定已取消，当前为通用对话">
            已取消文件限定
          </span>
          {overrideActive && (
            <button
              type="button"
              onClick={onRestoreDefault}
              className="btn-pill btn-ghost h-6 shrink-0 gap-1 px-2 text-[11px]"
              aria-label={restoreLabel}
              title={restoreTitle}
            >
              <RotateCcw className="h-3 w-3" aria-hidden="true" />
              {restoreLabel}
            </button>
          )}
        </>
      )}

      {pinnedFile && (
        <Link
          href="/chat"
          className="shrink-0 text-[11px] text-accent transition-opacity hover:opacity-80 hover:underline"
          title="退出文件级问答，开始普通聊天"
        >
          普通聊天
        </Link>
      )}
    </div>
  );
}
