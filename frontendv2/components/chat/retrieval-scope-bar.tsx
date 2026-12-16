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
  /** Effective scope the next question will use. */
  source: ChatScopeSource;
  /** Files the scope is limited to (explicit files or inherited sources). */
  files: RetrievalScopeFile[];
  /** True when the user explicitly chose all cloud files for this session. */
  overrideActive: boolean;
  /** True when file-level scope comes from the /chat?upload_uuid= entry. */
  pinnedFile: boolean;
  /** Switch this session to explicit all-cloud retrieval. */
  onSearchAll: () => void;
  /** Clear the explicit all-cloud override and return to the default scope. */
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
 * Compact retrieval-scope indicator shown above the composer. Displays whether
 * the next question searches explicit files, files inherited from the previous
 * answer, or all cloud files, and exposes the scope override controls.
 */
export function RetrievalScopeBar({
  source,
  files,
  overrideActive,
  pinnedFile,
  onSearchAll,
  onRestoreDefault,
}: RetrievalScopeBarProps) {
  const restricted = source !== "all";
  const labels = fileSummary(files);
  const restoreLabel = pinnedFile ? "恢复仅检索该文件" : "恢复自动沿用";
  const restoreTitle = pinnedFile
    ? "清除全部云盘覆盖，恢复仅检索该文件"
    : "清除全部云盘覆盖，后续提问恢复沿用上轮来源";
  const searchAllTitle =
    source === "inherited"
      ? "下一问改为在全部云盘文件中检索，不再沿用上轮来源"
      : "后续提问改为在全部云盘文件中检索";

  return (
    <div
      role="group"
      aria-label="检索范围"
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
            title={`仅检索 ${files.length} 个文件${labels ? `：${labels}` : ""}`}
          >
            仅检索 {files.length} 个文件{labels ? `：${labels}` : ""}
          </span>
          <button
            type="button"
            onClick={onSearchAll}
            className="btn-pill btn-ghost h-6 shrink-0 px-2 text-[11px]"
            aria-label="搜索全部云盘"
            title={searchAllTitle}
          >
            搜索全部云盘
          </button>
        </>
      )}

      {source === "inherited" && (
        <>
          <RotateCcw className="h-3.5 w-3.5 shrink-0 text-accent" aria-hidden="true" />
          <span
            className="min-w-0 flex-1 truncate"
            title={`下一问将沿用上轮来源的 ${files.length} 个文件${labels ? `：${labels}` : ""}`}
          >
            下一问将沿用上轮来源的 {files.length} 个文件{labels ? `：${labels}` : ""}
          </span>
          <button
            type="button"
            onClick={onSearchAll}
            className="btn-pill btn-ghost h-6 shrink-0 px-2 text-[11px]"
            aria-label="改为搜索全部云盘"
            title={searchAllTitle}
          >
            改为搜索全部云盘
          </button>
        </>
      )}

      {source === "all" && (
        <>
          <Search className="h-3.5 w-3.5 shrink-0 text-tertiary" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate">检索范围：全部云盘</span>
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
