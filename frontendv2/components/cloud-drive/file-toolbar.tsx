"use client";

/**
 * Cloud drive toolbar - sticky, frosted.
 *
 * Left: search input (app-cloud) + current folder title. Right: sort dropdown
 * + list/grid segmented control + share + upload button. (trash entry lives in the sidebar)
 * Sticks to the top of the main pane with a blur veil so content scrolls
 * beneath, matching Apple Finder / iCloud Drive.
 */
import { useState, useRef, useEffect } from "react";
import { motion, AnimatePresence } from "framer-motion";
import {
    List,
    LayoutGrid,
    ArrowUpDown,
    CloudUpload,
    Check,
    Folder,
    Loader2,
    RotateCcw,
    Search,
    Share2,
    Trash2,
    X,
} from "lucide-react";
import { cn } from "@/lib/utils";

export type ViewMode = "list" | "grid";
export type SortField = "original_name" | "file_size" | "created_at";
export type SortOrder = "asc" | "desc";
/** 搜索模式：文件名匹配 / 语义检索 */
export type SearchMode = "name" | "semantic";

/** 多选工具条（列表 / 网格 / 回收站共用）：全选、已选计数、批量动作。 */
export interface ToolbarSelection {
    count: number;
    selectableCount: number;
    allSelected: boolean;
    /** 回收站模式：删除 = 彻底删除，并显示「恢复」 */
    trashMode?: boolean;
    busy?: boolean;
    onToggleAll: () => void;
    onClear: () => void;
    onDelete: () => void;
    onRestore?: () => void;
}

interface FileToolbarProps {
    title: string;
    /** 手机端打开文件夹抽屉（md 以上侧栏常驻，不渲染） */
    onOpenFolders?: () => void;
    view: ViewMode;
    onViewChange: (v: ViewMode) => void;
    sort: SortField;
    order: SortOrder;
    onSortChange: (field: SortField, order: SortOrder) => void;
    onUploadClick: () => void;
    uploading: boolean;
    /** app-cloud additions */
    searchValue?: string;
    onSearchChange?: (q: string) => void;
    /** 搜索模式切换（文件名 / 语义）；缺省不渲染切换控件 */
    searchMode?: SearchMode;
    onSearchModeChange?: (mode: SearchMode) => void;
    /** 语义模式下「仅当前文件夹」勾选 */
    semanticOnlyFolder?: boolean;
    onSemanticOnlyFolderChange?: (value: boolean) => void;
    /** 根目录时无法限定文件夹，勾选框置灰 */
    semanticFolderDisabled?: boolean;
    canShare?: boolean;
    onShareClick?: () => void;
    /** 多选工具条；缺省不渲染（如语义检索等无多选能力的视图） */
    selection?: ToolbarSelection;
}

const SORT_LABELS: Record<SortField, string> = {
    original_name: "名称",
    file_size: "大小",
    created_at: "添加时间",
};

export function FileToolbar({
    title,
    onOpenFolders,
    view,
    onViewChange,
    sort,
    order,
    onSortChange,
    onUploadClick,
    uploading,
    searchValue,
    onSearchChange,
    searchMode = "name",
    onSearchModeChange,
    semanticOnlyFolder,
    onSemanticOnlyFolderChange,
    semanticFolderDisabled,
    canShare,
    onShareClick,
    selection,
}: FileToolbarProps) {
    const [sortOpen, setSortOpen] = useState(false);
    const sortRef = useRef<HTMLDivElement>(null);

    useEffect(() => {
        if (!sortOpen) return;
        const onDoc = (e: MouseEvent) => {
            if (sortRef.current && !sortRef.current.contains(e.target as Node)) {
                setSortOpen(false);
            }
        };
        document.addEventListener("mousedown", onDoc);
        return () => document.removeEventListener("mousedown", onDoc);
    }, [sortOpen]);

    return (
        <div className="sticky top-0 z-20 flex items-center justify-between gap-3 border-b border-border-subtle bg-background/75 px-5 py-2.5 backdrop-blur-xl">
            {/* Search + Title */}
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-2">
                {onOpenFolders && (
                    <button
                        type="button"
                        onClick={onOpenFolders}
                        title="文件夹"
                        aria-label="打开文件夹列表"
                        className="grid h-9 w-9 shrink-0 place-items-center rounded-full text-secondary transition-colors hover:bg-border-subtle hover:text-foreground md:hidden"
                    >
                        <Folder className="h-[18px] w-[18px]" />
                    </button>
                )}
                {(onSearchChange || onSearchModeChange) && (
                    <div className="order-last flex w-full min-w-0 flex-wrap items-center gap-x-2 gap-y-1.5 sm:order-none sm:w-auto sm:flex-nowrap">
                        {onSearchChange && (
                            <div className="relative min-w-0 flex-1 sm:w-auto sm:flex-none">
                                <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-tertiary" />
                                <input
                                    value={searchValue ?? ""}
                                    onChange={(e) => onSearchChange(e.target.value)}
                                    placeholder={searchMode === "semantic" ? "描述你要找的内容…" : "搜索文件…"}
                                    className="h-10 w-full rounded-full border border-border-subtle bg-surface pl-8 pr-7 text-[16px] text-foreground outline-none transition-all placeholder:text-tertiary focus:border-accent sm:h-8 sm:w-40 sm:text-[12px] sm:focus:w-56"
                                />
                                {searchValue ? (
                                    <button
                                        type="button"
                                        onClick={() => onSearchChange("")}
                                        className="absolute right-2 top-1/2 -translate-y-1/2 text-tertiary hover:text-foreground"
                                        aria-label="清空搜索"
                                    >
                                        <X className="h-3 w-3" />
                                    </button>
                                ) : null}
                            </div>
                        )}
                        {onSearchModeChange && (
                            <div className="flex shrink-0 items-center gap-0.5 rounded-[10px] bg-border-subtle/70 p-0.5">
                                <ModeBtn
                                    active={searchMode === "name"}
                                    onClick={() => onSearchModeChange("name")}
                                    label="文件名"
                                />
                                <ModeBtn
                                    active={searchMode === "semantic"}
                                    onClick={() => onSearchModeChange("semantic")}
                                    label="语义"
                                />
                            </div>
                        )}
                        {searchMode === "semantic" && onSemanticOnlyFolderChange && (
                            <label
                                title={
                                    semanticFolderDisabled
                                        ? "在根目录下无需限定范围"
                                        : "只在当前文件夹及其子文件夹内检索"
                                }
                                className={cn(
                                    "flex shrink-0 items-center gap-1.5 text-[11.5px]",
                                    semanticFolderDisabled
                                        ? "cursor-not-allowed text-tertiary"
                                        : "cursor-pointer text-secondary"
                                )}
                            >
                                <input
                                    type="checkbox"
                                    checked={!!semanticOnlyFolder && !semanticFolderDisabled}
                                    disabled={semanticFolderDisabled}
                                    onChange={(e) => onSemanticOnlyFolderChange(e.target.checked)}
                                    className="h-3.5 w-3.5 rounded border-border-subtle accent-[var(--color-accent)]"
                                />
                                仅当前文件夹
                            </label>
                        )}
                    </div>
                )}
                <h1 className="min-w-0 truncate text-[17px] font-semibold tracking-tight text-foreground">
                    {title}
                </h1>
            </div>

            {/* Actions */}
            <div className="flex shrink-0 items-center gap-2 self-start sm:self-center">
                {selection && selection.selectableCount > 0 && (
                    <div className="flex items-center gap-0.5">
                        <label className="flex cursor-pointer items-center gap-1.5 rounded-full px-2 py-1.5 text-[11.5px] text-secondary transition-colors hover:bg-border-subtle">
                            <input
                                type="checkbox"
                                checked={selection.allSelected}
                                onChange={selection.onToggleAll}
                                aria-label={selection.allSelected ? "取消全选" : "全选"}
                                className="h-3.5 w-3.5 cursor-pointer rounded border-border-subtle accent-[var(--color-accent)]"
                            />
                            <span className="hidden whitespace-nowrap sm:inline">
                                {selection.allSelected ? "取消全选" : "全选"}
                            </span>
                        </label>
                        {selection.count > 0 && (
                            <>
                                <span className="whitespace-nowrap text-[11.5px] tabular-nums text-secondary">
                                    已选 {selection.count} 项
                                </span>
                                {selection.trashMode && selection.onRestore && (
                                    <button
                                        type="button"
                                        onClick={selection.onRestore}
                                        disabled={selection.busy}
                                        title="恢复选中文件"
                                        className="flex items-center gap-1 rounded-full px-2 py-1.5 text-[11.5px] text-accent transition-colors hover:bg-accent-soft disabled:cursor-not-allowed disabled:opacity-50"
                                    >
                                        <RotateCcw className="h-3.5 w-3.5" />
                                        <span className="hidden sm:inline">恢复</span>
                                    </button>
                                )}
                                <button
                                    type="button"
                                    onClick={selection.onDelete}
                                    disabled={selection.busy}
                                    title={selection.trashMode ? "彻底删除选中文件" : "删除选中文件"}
                                    className="flex items-center gap-1 rounded-full px-2 py-1.5 text-[11.5px] text-red-500 transition-colors hover:bg-red-500/10 disabled:cursor-not-allowed disabled:opacity-50"
                                >
                                    <Trash2 className="h-3.5 w-3.5" />
                                    <span className="hidden sm:inline">
                                        {selection.trashMode ? "彻底删除" : "删除"}
                                    </span>
                                </button>
                                <button
                                    type="button"
                                    onClick={selection.onClear}
                                    title="清空选择"
                                    aria-label="清空选择"
                                    className="grid h-7 w-7 place-items-center rounded-full text-tertiary transition-colors hover:bg-border-subtle hover:text-foreground"
                                >
                                    <X className="h-3 w-3" />
                                </button>
                            </>
                        )}
                    </div>
                )}
                {onShareClick && (
                    <button
                        type="button"
                        onClick={onShareClick}
                        disabled={!canShare}
                        title={canShare ? "分享选中文件" : "先选中一个文件"}
                        aria-label={
                            canShare
                                ? selection && selection.count > 0
                                    ? `分享选中的 ${selection.count} 个文件`
                                    : "分享选中文件"
                                : "先选中一个文件"
                        }
                        className="flex items-center gap-1 rounded-full px-2.5 py-1.5 text-[12px] text-secondary transition-colors hover:bg-border-subtle hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"
                    >
                        <Share2 className="h-3.5 w-3.5" />
                        <span className="hidden sm:inline">分享</span>
                    </button>
                )}

                {/* Sort */}
                <div ref={sortRef} className="relative">
                    <button
                        type="button"
                        onClick={() => setSortOpen((v) => !v)}
                        title="排序"
                        className="flex items-center gap-1 rounded-full px-2.5 py-1.5 text-[12px] text-secondary transition-colors hover:bg-border-subtle hover:text-foreground"
                    >
                        <ArrowUpDown className="h-3.5 w-3.5" />
                        <span className="hidden sm:inline">{SORT_LABELS[sort]}</span>
                    </button>
                    <AnimatePresence>
                        {sortOpen && (
                            <motion.div
                                initial={{ opacity: 0, y: -4, scale: 0.97 }}
                                animate={{ opacity: 1, y: 0, scale: 1 }}
                                exit={{ opacity: 0, y: -4, scale: 0.97 }}
                                transition={{ duration: 0.14 }}
                                className="absolute right-0 top-full mt-1.5 w-44 overflow-hidden rounded-xl border border-border bg-surface py-1 shadow-[0_8px_28px_rgba(0,0,0,0.10)]"
                            >
                                {(Object.keys(SORT_LABELS) as SortField[]).map((field) => (
                                    <button
                                        key={field}
                                        type="button"
                                        onClick={() => {
                                            onSortChange(
                                                field,
                                                sort === field && order === "asc" ? "desc" : "asc"
                                            );
                                            setSortOpen(false);
                                        }}
                                        className={cn(
                                            "flex w-full items-center justify-between px-3 py-1.5 text-[13px] transition-colors hover:bg-border-subtle",
                                            sort === field ? "text-accent" : "text-foreground"
                                        )}
                                    >
                                        <span>{SORT_LABELS[field]}</span>
                                        {sort === field && (
                                            <span className="text-[10px] text-tertiary">
                                                {order === "asc" ? "升序" : "降序"}
                                            </span>
                                        )}
                                    </button>
                                ))}
                                <div className="my-1 border-t border-border-subtle" />
                                <button
                                    type="button"
                                    onClick={() => {
                                        onSortChange(sort, order === "asc" ? "desc" : "asc");
                                        setSortOpen(false);
                                    }}
                                    className="flex w-full items-center gap-2 px-3 py-1.5 text-[13px] text-foreground transition-colors hover:bg-border-subtle"
                                >
                                    <Check
                                        className={cn(
                                            "h-3.5 w-3.5",
                                            order === "asc" ? "text-accent" : "text-transparent"
                                        )}
                                    />
                                    升序
                                </button>
                                <button
                                    type="button"
                                    onClick={() => {
                                        onSortChange(sort, "desc");
                                        setSortOpen(false);
                                    }}
                                    className="flex w-full items-center gap-2 px-3 py-1.5 text-[13px] text-foreground transition-colors hover:bg-border-subtle"
                                >
                                    <Check
                                        className={cn(
                                            "h-3.5 w-3.5",
                                            order === "desc" ? "text-accent" : "text-transparent"
                                        )}
                                    />
                                    降序
                                </button>
                            </motion.div>
                        )}
                    </AnimatePresence>
                </div>

                {/* View toggle */}
                <div className="flex items-center gap-0.5 rounded-[10px] bg-border-subtle/70 p-0.5">
                    <SegBtn
                        active={view === "list"}
                        onClick={() => onViewChange("list")}
                        icon={<List className="h-3.5 w-3.5" />}
                        label="列表"
                    />
                    <SegBtn
                        active={view === "grid"}
                        onClick={() => onViewChange("grid")}
                        icon={<LayoutGrid className="h-3.5 w-3.5" />}
                        label="网格"
                    />
                </div>

                {/* Upload */}
                <button
                    type="button"
                    onClick={onUploadClick}
                    disabled={uploading}
                    className="btn-pill btn-primary h-10 px-3.5 text-[12px] md:h-8"
                >
                    {uploading ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                        <CloudUpload className="h-3.5 w-3.5" />
                    )}
                    <span className="hidden sm:inline">上传</span>
                </button>
            </div>
        </div>
    );
}

/** 搜索模式按钮（与视图切换同款分段样式，各自独立的滑动指示器） */
function ModeBtn({
    active,
    onClick,
    label,
}: {
    active: boolean;
    onClick: () => void;
    label: string;
}) {
    return (
        <button
            type="button"
            onClick={onClick}
            aria-pressed={active}
            className={cn(
                "relative inline-flex items-center rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors duration-200",
                active ? "text-foreground" : "text-secondary hover:text-foreground"
            )}
        >
            {active && (
                <motion.span
                    layoutId="cloud-search-mode"
                    className="absolute inset-0 rounded-md bg-surface shadow-[0_1px_2px_rgba(0,0,0,0.10),0_0_0_0.5px_rgba(0,0,0,0.05)]"
                    transition={{ type: "spring", stiffness: 420, damping: 34, mass: 0.6 }}
                />
            )}
            <span className="relative z-10">{label}</span>
        </button>
    );
}

function SegBtn({
    active,
    onClick,
    icon,
    label,
}: {
    active: boolean;
    onClick: () => void;
    icon: React.ReactNode;
    label: string;
}) {
    return (
        <button
            type="button"
            onClick={onClick}
            aria-pressed={active}
            className={cn(
                "relative inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors duration-200",
                active ? "text-foreground" : "text-secondary hover:text-foreground"
            )}
        >
            {active && (
                <motion.span
                    layoutId="cloud-view-active"
                    className="absolute inset-0 rounded-md bg-surface shadow-[0_1px_2px_rgba(0,0,0,0.10),0_0_0_0.5px_rgba(0,0,0,0.05)]"
                    transition={{ type: "spring", stiffness: 420, damping: 34, mass: 0.6 }}
                />
            )}
            <span className="relative z-10 flex items-center gap-1.5">
                {icon}
                <span className="hidden sm:inline">{label}</span>
            </span>
        </button>
    );
}
