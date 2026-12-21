"use client";

/**
 * Share dialog — create/copy/revoke Baidu-style share links for one file, a
 * folder, OR a multi-file selection (bulk share). Extraction code (optional),
 * expiry (days), download cap. The share URL is an anonymous route (/cloud/s/<token>).
 *
 * 多选分享：后端没有「多文件分享行」，因此多选 = 对每个文件顺序创建一条相同设置的
 * 分享（createShares 客户端编排，逐项隔离失败）；弹窗按文件展示链接与失败原因，
 * 支持复制单个 / 复制全部 / 单项重试，合规确认闸门与单文件分享完全一致。
 *
 * 合规警告前置：首次打开时弹出《分享规范》+《内容审核说明》，合并为单一
 * 勾选确认（用户点击「同意并继续」后把确认状态写入 localStorage，按政策版本
 * 号），同一浏览器后续打开分享弹窗不再重复显示该警告层；创建请求固定带
 * legalAck + contentReviewAck: true（app-cloud 强制校验，缺省 422）。
 *
 * 视觉：Google Material 3 —— 实色 scrim、28px 对话框圆角、容器化图标、
 * 选择行状态层（surface-container → secondary-container）、胶囊按钮，
 * 与 quiz 域同一套 Google 语言。
 *
 * 结构：整棵弹窗 createPortal 到 body。警告层与分享主体是「同一个 scrim 下
 * 的二选一视图」（AnimatePresence mode="wait"），不嵌套对话框 —— 嵌套会让
 * 28px 圆角与阴影被父级 16px 圆角 + overflow-hidden 裁切，四周漏出底层表单。
 *
 * The body is a keyed child mounted per-open — all dialog state resets via
 * unmount (no state-sync effects).
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, motion } from "framer-motion";
import { AlertCircle, Check, Copy, Link2, Loader2, Lock, Scale, ShieldAlert, X } from "lucide-react";
import {
    cloudApi,
    type CloudShareCreateParams,
    type CloudShareView,
} from "@/lib/api/cloud";
import { getShareBaseUrl } from "@/lib/api/share";
import { SHARE_PATHS } from "@/lib/api/prefix";
import { Select } from "@/components/ui/select";
import { emitAppToast } from "@/lib/app-toast";

/** 单文件分享目标；多选时 files.length > 1（每个文件一条同配置分享）。 */
export interface ShareFileTarget {
    uploadUuid: string;
    name: string;
}

export type ShareDialogTarget =
    | { type: "file"; files: ShareFileTarget[] }
    | { type: "folder"; folderId: number; name: string };

interface ShareDialogProps {
    open: boolean;
    /** 文件 / 文件夹 / 多文件分享目标（null = 不渲染） */
    target: ShareDialogTarget | null;
    onClose: () => void;
}

export function ShareDialog({ open, target, onClose }: ShareDialogProps) {
    const targetKey =
        target?.type === "file"
            ? `files-${target.files.map((f) => f.uploadUuid).join(",")}`
            : target
              ? `folder-${target.folderId}`
              : "";
    // portal 到 body：避开页面 transform 祖先（会让 fixed 失效）与父级 overflow 裁切。
    if (!open || !target || typeof document === "undefined") return null;
    return createPortal(
        <AnimatePresence>
            <ShareDialogBody key={targetKey} target={target} onClose={onClose} />
        </AnimatePresence>,
        document.body,
    );
}

const WARNINGS = [
    "分享内容将公开可访问，你必须遵守《中华人民共和国网络安全法》等法律法规；",
    "严禁制作、复制、发布、传播任何违法内容（含侵权、色情、暴恐、谣言等）；",
    "违规分享的法律责任由分享者本人承担；平台可依法审核并封禁违规内容。",
];

// 内容审核告知（第二条单独确认，与上方规范确认分开留档）
const REVIEW_NOTICE = [
    "为处理举报与违法内容，平台管理员可依法查看本分享的文件内容用于审核；",
    "审核为受控预览，不提供原文件下载，且每次查看都会记录审计日志。",
];

const ACK_POLICY_VERSION = "2026-10-v1";
const ACK_STORAGE_KEY = `mindbase:share:ack:${ACK_POLICY_VERSION}`;

function hasAckedSharePolicy(): boolean {
    if (typeof window === "undefined") return false;
    try {
        return window.localStorage.getItem(ACK_STORAGE_KEY) === "1";
    } catch {
        return false;
    }
}

function setAckedSharePolicy(): void {
    if (typeof window === "undefined") return;
    try {
        window.localStorage.setItem(ACK_STORAGE_KEY, "1");
    } catch {
        // ignore private-mode / quota
    }
}

/** 与后端 validateShareCode 对齐：忽略空格/连字符，3-16 位字母数字。 */
function normalizeShareCode(value: string): string {
    return value.trim().replace(/[\s-]/g, "").toUpperCase();
}

function isValidShareCode(value: string): boolean {
    return /^[A-Z0-9]{3,16}$/.test(normalizeShareCode(value));
}

async function copyTextToClipboard(text: string): Promise<boolean> {
    try {
        if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) return false;
        await navigator.clipboard.writeText(text);
        return true;
    } catch {
        return false;
    }
}

/** M3 复选框视觉（18px 方形，选中填充主色）。需与前面的 `peer` input 同级。 */
function M3Checkbox({ checked }: { checked: boolean }) {
    return (
        <span
            aria-hidden
            className={`grid h-[18px] w-[18px] shrink-0 place-items-center rounded-[3px] border-2 transition-colors peer-focus-visible:ring-[3px] peer-focus-visible:ring-[rgba(11,87,208,0.32)] ${
                checked ? "border-[#0b57d0] bg-[#0b57d0] text-white" : "border-[#444746] bg-transparent text-transparent"
            }`}
        >
            <Check className="h-3 w-3" strokeWidth={3.5} />
        </span>
    );
}

/** M3 选择行：未选 surface-container，选中 secondary-container；整行可点。 */
function AckRow({
    checked,
    onChange,
    children,
}: {
    checked: boolean;
    onChange: (next: boolean) => void;
    children: ReactNode;
}) {
    return (
        <label
            className={`group mt-3 flex cursor-pointer items-start gap-3 rounded-2xl px-3.5 py-3 transition-colors ${
                checked ? "bg-[#d3e3fd]" : "bg-[#f0f4f9] hover:bg-[#e9eef6]"
            }`}
        >
            <input
                type="checkbox"
                checked={checked}
                onChange={(e) => onChange(e.target.checked)}
                className="peer sr-only"
            />
            <M3Checkbox checked={checked} />
            <span className={`text-[13px] leading-5 ${checked ? "text-[#041e49]" : "text-[#1f1f1f]"}`}>
                {children}
            </span>
        </label>
    );
}

/** 多选分享的逐文件结果：token 非空 = 已创建；否则 detail 给出失败原因。 */
interface BulkOutcome {
    uploadUuid: string;
    name: string;
    token?: string;
    detail?: string;
}

function ShareDialogBody({
    target,
    onClose,
}: {
    target: ShareDialogTarget;
    onClose: () => void;
}) {
    const files = target.type === "file" ? target.files : [];
    const folderId = target.type === "folder" ? target.folderId : null;
    const singleFile =
        target.type === "file" && target.files.length === 1 ? target.files[0] : null;
    const singleUuid = singleFile?.uploadUuid ?? null;
    const isMulti = target.type === "file" && target.files.length > 1;
    const titleName =
        target.type === "folder"
            ? target.name
            : files.length === 1
              ? (files[0]?.name ?? "文件")
              : `${files.length} 个文件`;
    const [shares, setShares] = useState<CloudShareView[]>([]);
    // starts true: the mount effect kicks off the initial fetch
    const [loading, setLoading] = useState(true);
    const [loadError, setLoadError] = useState<string | null>(null);
    const [newShareId, setNewShareId] = useState<number | null>(null);
    const [busy, setBusy] = useState(false);
    const [useCode, setUseCode] = useState(false);
    const [code, setCode] = useState("");
    const [expiresInDays, setExpiresInDays] = useState(7);
    const [maxDownloads, setMaxDownloads] = useState("");
    const [copiedId, setCopiedId] = useState<number | string | null>(null);
    // 多选分享：逐文件创建结果 + 进度（顺序创建，失败行可单独重试）
    const [outcomes, setOutcomes] = useState<BulkOutcome[]>([]);
    const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
    // 多选首轮创建时的参数快照：单项重试必须沿用同一设置，不受表单后续编辑影响
    const [bulkParams, setBulkParams] = useState<CloudShareCreateParams | null>(null);
    // ── 合规与审核告知：合并为一个确认项，首次打开时显示警告层 ──
    const alreadyAcked = hasAckedSharePolicy();
    const [policyAck, setPolicyAck] = useState(alreadyAcked);
    const [agreementConfirmed, setAgreementConfirmed] = useState(alreadyAcked);
    // 重设提取码（legacy 哈希行不可见 → 换新码；链接与 token 不变）
    const [resetCodeId, setResetCodeId] = useState<number | null>(null);
    const [resetCodeValue, setResetCodeValue] = useState("");
    const [resetCodeError, setResetCodeError] = useState<string | null>(null);
    // 撤销为不可逆操作：行内二次确认，避免误点
    const [revokeConfirmId, setRevokeConfirmId] = useState<number | null>(null);
    const [revokeError, setRevokeError] = useState<{ id: number; message: string } | null>(null);
    const [error, setError] = useState<string | null>(null);
    // 分享域名/公网 IP（/api/share-base），空则回退当前访问地址
    const [shareBase, setShareBase] = useState(() =>
        typeof window !== "undefined" ? window.location.origin : "",
    );
    const acknowledgementsComplete = policyAck;
    const dialogRef = useRef<HTMLDivElement>(null);
    const restoreFocusRef = useRef<HTMLElement | null>(null);

    useEffect(() => {
        void getShareBaseUrl().then((base) => {
            setShareBase(base || (typeof window !== "undefined" ? window.location.origin : ""));
        });
    }, []);

    useEffect(() => {
        restoreFocusRef.current =
            document.activeElement instanceof HTMLElement ? document.activeElement : null;
        return () => {
            restoreFocusRef.current?.focus?.();
        };
    }, []);

    useEffect(() => {
        const frame = window.requestAnimationFrame(() => {
            if (!agreementConfirmed) {
                dialogRef.current?.querySelector<HTMLElement>('[role="dialog"]')?.focus();
            }
        });
        return () => window.cancelAnimationFrame(frame);
    }, [agreementConfirmed]);

    useEffect(() => {
        const onKeyDown = (event: KeyboardEvent) => {
            // 下拉菜单等子控件已处理的按键（如 Select 的 Escape）不再冒泡关闭弹窗
            if (event.defaultPrevented) return;
            if (event.key === "Escape") {
                if (!busy) onClose();
                return;
            }
            if (event.key !== "Tab") return;
            const dialog = dialogRef.current?.querySelector<HTMLElement>('[role="dialog"]');
            if (!dialog) return;
            const focusables = Array.from(
                dialog.querySelectorAll<HTMLElement>(
                    'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
                ),
            ).filter((el) => el.getClientRects().length > 0);
            if (focusables.length === 0) {
                event.preventDefault();
                dialog.focus();
                return;
            }
            const first = focusables[0];
            const last = focusables[focusables.length - 1];
            const active = document.activeElement;
            if (event.shiftKey) {
                if (active === first || active === dialog || !dialog.contains(active)) {
                    event.preventDefault();
                    last.focus();
                }
            } else if (active === last || !dialog.contains(active)) {
                event.preventDefault();
                first.focus();
            }
        };
        window.addEventListener("keydown", onKeyDown);
        return () => window.removeEventListener("keydown", onKeyDown);
    }, [busy, onClose]);

    const fullUrlFor = (token: string) => `${shareBase}${SHARE_PATHS.cloud}/${token}`;

    const refresh = useCallback(async () => {
        // 多选不预取每个文件的既有分享（会打 N 次列表接口），只展示本次创建结果。
        if (isMulti) return;
        setLoading(true);
        setLoadError(null);
        try {
            const res =
                folderId != null
                    ? await cloudApi.listFolderShares(folderId)
                    : singleUuid
                      ? await cloudApi.listShares(singleUuid)
                      : { shares: [], total: 0 };
            setShares(res.shares);
        } catch (e) {
            setShares([]);
            setLoadError(e instanceof Error ? e.message : "加载失败");
        } finally {
            setLoading(false);
        }
    }, [folderId, singleUuid, isMulti]);

    useEffect(() => {
        // mount fetch: async body so no setState runs synchronously in the effect
        const run = async () => {
            await Promise.resolve();
            await refresh();
        };
        void run();
    }, [refresh]);

    /** 校验并组装创建参数（单选 / 多选 / 文件夹共用同一套设置）。 */
    const buildCreateParams = (): CloudShareCreateParams | null => {
        const normalizedCode = normalizeShareCode(code);
        if (useCode && !isValidShareCode(code)) {
            setError("提取码需为 3-16 位字母或数字");
            return null;
        }
        const md = maxDownloads.trim();
        if (md && (!/^\d+$/.test(md) || Number(md) < 1 || !Number.isSafeInteger(Number(md)))) {
            setError("下载次数上限需为正整数，或留空不限");
            return null;
        }
        // 合规警告 + 内容审核告知均已前置确认，创建请求固定带两个 ack
        return {
            ...(useCode && normalizedCode ? { code: normalizedCode } : {}),
            expiresInDays,
            ...(md ? { maxDownloads: Number(md) } : {}),
            legalAck: true,
            contentReviewAck: true,
        };
    };

    const handleCreate = async () => {
        setError(null);
        const params = buildCreateParams();
        if (!params) return;
        setBusy(true);
        try {
            if (isMulti) {
                setOutcomes(files.map((f) => ({ uploadUuid: f.uploadUuid, name: f.name })));
                setProgress({ done: 0, total: files.length });
                setBulkParams(params);
                const res = await cloudApi.createShares(files, params, (done, total) =>
                    setProgress({ done, total }),
                );
                setOutcomes((prev) =>
                    prev.map((item) => {
                        const created = res.created.find((c) => c.uploadUuid === item.uploadUuid);
                        if (created) {
                            const token = created.share.shareToken;
                            return token
                                ? { ...item, token, detail: undefined }
                                : { ...item, detail: "链接生成失败，请重试" };
                        }
                        const failure = res.failed.find((f) => f.uploadUuid === item.uploadUuid);
                        return { ...item, detail: failure?.detail ?? "创建失败" };
                    }),
                );
                return;
            }
            if (target.type === "folder") {
                const res = await cloudApi.createFolderShare(target.folderId, params);
                setNewShareId(res.id ?? null);
            } else if (singleFile) {
                const res = await cloudApi.createShare(singleFile.uploadUuid, params);
                setNewShareId(res.id ?? null);
            }
            await refresh();
        } catch (e) {
            setError(e instanceof Error ? e.message : "创建失败");
        } finally {
            setBusy(false);
            setProgress(null);
        }
    };

    /** 单独重试某个失败文件的分享创建（成功后清除该行错误）。 */
    const retryOutcome = async (uploadUuid: string) => {
        const file = files.find((f) => f.uploadUuid === uploadUuid);
        if (!file) return;
        setError(null);
        // 复用首轮参数快照；没有快照时才从当前表单构建（正常流程不会走到）
        const params = bulkParams ?? buildCreateParams();
        if (!params) return;
        setBusy(true);
        try {
            const share = await cloudApi.createShare(file.uploadUuid, params);
            const token = share.shareToken;
            setOutcomes((prev) =>
                prev.map((item) =>
                    item.uploadUuid === uploadUuid
                        ? token
                            ? { ...item, token, detail: undefined }
                            : { ...item, detail: "链接生成失败，请重试" }
                        : item,
                ),
            );
        } catch (e) {
            setOutcomes((prev) =>
                prev.map((item) =>
                    item.uploadUuid === uploadUuid
                        ? { ...item, detail: e instanceof Error ? e.message : "创建失败" }
                        : item,
                ),
            );
        } finally {
            setBusy(false);
        }
    };

    /** 复制全部已创建链接（每行「文件名: 链接」）。 */
    const copyAllOutcomes = async () => {
        const lines: string[] = [];
        for (const item of outcomes) {
            if (item.token) lines.push(`${item.name}: ${fullUrlFor(item.token)}`);
        }
        if (lines.length === 0) return;
        const ok = await copyTextToClipboard(lines.join("\n"));
        if (!ok) {
            emitAppToast("error", "复制失败，请手动选择链接复制");
            return;
        }
        setError(null);
        setCopiedId("all");
        setTimeout(() => setCopiedId((cur) => (cur === "all" ? null : cur)), 1500);
    };

    const successCount = outcomes.filter((item) => item.token).length;
    const bulkStarted = isMulti && outcomes.length > 0;
    const formLocked = busy || bulkStarted;

    const handleResetCode = async (id: number) => {
        if (!isValidShareCode(resetCodeValue)) {
            setResetCodeError("提取码需为 3-16 位字母或数字");
            return;
        }
        setResetCodeError(null);
        setBusy(true);
        try {
            await cloudApi.updateShareCode(id, normalizeShareCode(resetCodeValue));
            setResetCodeId(null);
            setResetCodeValue("");
            await refresh();
        } catch (e) {
            setResetCodeError(e instanceof Error ? e.message : "重设失败");
        } finally {
            setBusy(false);
        }
    };

    const handleRevoke = async (id: number) => {
        setError(null);
        setRevokeError(null);
        setBusy(true);
        try {
            await cloudApi.revokeShare(id);
            setRevokeConfirmId(null);
            await refresh();
        } catch (e) {
            setRevokeError({ id, message: e instanceof Error ? e.message : "撤销失败，请重试" });
        } finally {
            setBusy(false);
        }
    };

    const copyLink = async (id: number | string, url: string) => {
        const ok = await copyTextToClipboard(url);
        if (!ok) {
            emitAppToast("error", "复制失败，请手动选择内容复制");
            return;
        }
        setError(null);
        setCopiedId(id);
        setTimeout(() => setCopiedId((cur) => (cur === id ? null : cur)), 1500);
    };

    return (
        <motion.div
            ref={dialogRef}
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.15 }}
            className="fixed inset-0 z-[100] flex items-center justify-center bg-[rgba(32,33,36,0.5)] p-4"
            onClick={() => (busy ? undefined : onClose())}
        >
            {/* 警告层与分享主体二选一：同一个 scrim，不叠对话框 */}
            <AnimatePresence mode="wait">
                {!agreementConfirmed ? (
                    <motion.div
                        key="gate"
                        initial={{ opacity: 0, scale: 0.97, y: 10 }}
                        animate={{ opacity: 1, scale: 1, y: 0 }}
                        exit={{ opacity: 0, scale: 0.97, y: 6 }}
                        transition={{ duration: 0.18, ease: [0.2, 0, 0, 1] }}
                        role="dialog"
                        aria-modal="true"
                        tabIndex={-1}
                        aria-labelledby="share-agreement-title"
                        aria-describedby="share-agreement-desc"
                        onClick={(e) => e.stopPropagation()}
                        className="flex max-h-[calc(100dvh-2rem)] w-full max-w-[520px] flex-col overflow-hidden rounded-[28px] bg-white text-[#1f1f1f] shadow-[0_4px_4px_rgba(60,64,67,0.16),0_12px_32px_8px_rgba(60,64,67,0.16)] outline-none"
                    >
                        {/* 标题区 */}
                        <div className="flex shrink-0 items-start gap-3.5 px-6 pb-1 pt-6">
                            <span className="grid h-11 w-11 shrink-0 place-items-center rounded-full bg-[#fef7e0] text-[#b06000]">
                                <ShieldAlert className="h-[22px] w-[22px]" strokeWidth={1.8} />
                            </span>
                            <div className="min-w-0 flex-1 pt-0.5">
                                <h3
                                    id="share-agreement-title"
                                    className="text-[22px] font-normal leading-7 tracking-[-0.01em] text-[#1f1f1f]"
                                >
                                    分享前请确认
                                </h3>
                                <p id="share-agreement-desc" className="mt-1.5 text-[13px] leading-5 text-[#444746]">
                                    分享链接公开可访问，任何人获得链接即可查看。请阅读并确认以下分享规范及内容审核说明。
                                </p>
                            </div>
                        </div>

                        {/* 正文：合并为单一确认区（不在对话框里再套卡片） */}
                        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-6 pb-1 pt-4">
                            <section>
                                <div className="flex items-center gap-1.5">
                                    <Scale className="h-4 w-4 shrink-0 text-[#444746]" strokeWidth={1.8} />
                                    <h4 className="text-[13px] font-medium text-[#1f1f1f]">法律法规与分享责任</h4>
                                </div>
                                <ul className="mt-2 pl-6 text-[13px] leading-5 text-[#444746]">
                                    {WARNINGS.map((w) => (
                                        <li key={w} className="flex gap-2">
                                            <span aria-hidden className="select-none text-[#747775]">
                                                •
                                            </span>
                                            <span>{w}</span>
                                        </li>
                                    ))}
                                </ul>

                                <div className="my-4 h-px bg-[#e0e3e1]" />

                                <div className="flex items-center gap-1.5">
                                    <Lock className="h-4 w-4 shrink-0 text-[#444746]" strokeWidth={1.8} />
                                    <h4 className="text-[13px] font-medium text-[#1f1f1f]">内容审核说明</h4>
                                </div>
                                <ul className="mt-2 pl-6 text-[13px] leading-5 text-[#444746]">
                                    {REVIEW_NOTICE.map((w) => (
                                        <li key={w} className="flex gap-2">
                                            <span aria-hidden className="select-none text-[#747775]">
                                                •
                                            </span>
                                            <span>{w}</span>
                                        </li>
                                    ))}
                                </ul>
                                <AckRow checked={policyAck} onChange={setPolicyAck}>
                                    我已阅读并同意以上分享规范及内容审核说明
                                </AckRow>
                            </section>
                        </div>

                        {/* 动作区：文字按钮 + 填充按钮（M3） */}
                        <div className="flex shrink-0 flex-col gap-3 px-6 pb-5 pt-3 sm:flex-row sm:items-center sm:justify-between">
                            <span
                                aria-live="polite"
                                className="order-2 text-[12px] leading-4 text-[#747775] sm:order-1"
                            >
                                {acknowledgementsComplete ? "已完成确认" : "还需完成确认"}
                            </span>
                            <div className="order-1 flex items-center gap-2 sm:order-2">
                                <button
                                    type="button"
                                    onClick={onClose}
                                    className="h-10 flex-1 rounded-full px-5 text-[13px] font-medium text-[#0b57d0] transition-colors hover:bg-[rgba(11,87,208,0.08)] sm:flex-none"
                                >
                                    取消分享
                                </button>
                                <button
                                    type="button"
                                    onClick={() => {
                                        setAckedSharePolicy();
                                        setAgreementConfirmed(true);
                                    }}
                                    disabled={!acknowledgementsComplete}
                                    className="h-10 flex-1 rounded-full bg-[#0b57d0] px-5 text-[13px] font-medium text-white transition-all enabled:hover:bg-[#0a4cb5] enabled:hover:shadow-[0_1px_2px_rgba(60,64,67,0.3),0_1px_3px_1px_rgba(60,64,67,0.15)] disabled:cursor-not-allowed disabled:bg-[rgba(31,31,31,0.12)] disabled:text-[rgba(31,31,31,0.38)] sm:flex-none"
                                >
                                    同意并继续
                                </button>
                            </div>
                        </div>
                    </motion.div>
                ) : (
                    <motion.div
                        key="main"
                        initial={{ opacity: 0, scale: 0.97, y: 10 }}
                        animate={{ opacity: 1, scale: 1, y: 0 }}
                        exit={{ opacity: 0, scale: 0.97, y: 10 }}
                        transition={{ duration: 0.18, ease: [0.2, 0, 0, 1] }}
                        role="dialog"
                        aria-modal="true"
                        tabIndex={-1}
                        aria-labelledby="share-dialog-title"
                        onClick={(e) => e.stopPropagation()}
                        onAnimationComplete={() => {
                            if (!agreementConfirmed) return;
                            const dialog = dialogRef.current?.querySelector<HTMLElement>('[role="dialog"]');
                            if (dialog && !dialog.contains(document.activeElement)) dialog.focus();
                        }}
                        className="flex max-h-[calc(100dvh-2rem)] w-full max-w-[560px] flex-col overflow-hidden rounded-[28px] bg-white text-[#1f1f1f] shadow-[0_4px_4px_rgba(60,64,67,0.16),0_12px_32px_8px_rgba(60,64,67,0.16)] outline-none"
                    >
                        {/* 标题区 */}
                        <header className="flex shrink-0 items-start gap-3.5 px-6 pb-2 pt-6">
                            <span className="grid h-11 w-11 shrink-0 place-items-center rounded-full bg-[#e8f0fe] text-[#0b57d0]">
                                <Link2 className="h-[22px] w-[22px]" strokeWidth={1.8} />
                            </span>
                            <div className="min-w-0 flex-1 pt-0.5">
                                <h2
                                    id="share-dialog-title"
                                    title={titleName}
                                    className="truncate text-[20px] font-normal leading-7 tracking-[-0.01em]"
                                >
                                    分享「{titleName}」
                                </h2>
                                <p className="mt-1 text-[13px] leading-5 text-[#444746]">
                                    {isMulti
                                        ? `将按相同设置分别为 ${files.length} 个文件创建分享链接`
                                        : "任何获得链接的人都可以查看"}
                                </p>
                            </div>
                            <button
                                type="button"
                                onClick={onClose}
                                disabled={busy}
                                aria-label="关闭"
                                className="-mr-2 grid h-10 w-10 shrink-0 place-items-center rounded-full text-[#444746] transition-colors hover:bg-[rgba(31,31,31,0.06)] disabled:cursor-not-allowed disabled:opacity-40"
                            >
                                <X className="h-5 w-5" />
                            </button>
                        </header>

                        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-6 pb-6 pt-4">
                            {isMulti && (
                                <p className="mb-3 rounded-lg bg-[#f0f4f9] px-3 py-2 text-[12px] leading-5 text-[#444746]">
                                    已选 {files.length} 个文件：以下设置将应用到每一个文件，逐个创建分享链接。
                                </p>
                            )}
                            {/* 创建表单 */}
                            <section className="space-y-3">
                                <div className="flex items-center gap-3">
                                    <span className="w-[64px] shrink-0 text-[13px] text-[#444746]">有效期</span>
                                    <Select
                                        className="w-[140px]"
                                        disabled={formLocked}
                                        value={String(expiresInDays)}
                                        onChange={(v) => setExpiresInDays(Number(v))}
                                        ariaLabel="有效期"
                                        options={[
                                            { value: "1", label: "1 天" },
                                            { value: "7", label: "7 天" },
                                            { value: "30", label: "30 天" },
                                            { value: "0", label: "永久" },
                                        ]}
                                    />
                                </div>
                                <div className="flex items-center gap-3">
                                    <span className="w-[64px] shrink-0 text-[13px] text-[#444746]">下载上限</span>
                                    <input
                                        type="number"
                                        min={1}
                                        step={1}
                                        inputMode="numeric"
                                        aria-label="下载次数上限"
                                        disabled={formLocked}
                                        value={maxDownloads}
                                        onChange={(e) => setMaxDownloads(e.target.value)}
                                        placeholder="不限"
                                        className="h-9 w-[140px] rounded-lg border border-[#c4c7c5] bg-white px-3 text-[13px] text-[#1f1f1f] outline-none transition-colors placeholder:text-[#747775] focus:border-[#0b57d0]"
                                    />
                                    <span className="text-[12px] text-[#747775]">留空即不限次数</span>
                                </div>
                                <div className="flex items-center gap-3">
                                    <span className="w-[64px] shrink-0 text-[13px] text-[#444746]">提取码</span>
                                    <label className="flex cursor-pointer items-center gap-2">
                                        <input
                                            type="checkbox"
                                            checked={useCode}
                                            disabled={formLocked}
                                            onChange={(e) => setUseCode(e.target.checked)}
                                            className="peer sr-only"
                                        />
                                        <M3Checkbox checked={useCode} />
                                        <span className="text-[13px] text-[#1f1f1f]">启用</span>
                                    </label>
                                    {useCode && (
                                        <input
                                            value={code}
                                            disabled={formLocked}
                                            onChange={(e) => setCode(e.target.value)}
                                            placeholder="3-16 位字母/数字"
                                            maxLength={16}
                                            aria-label="提取码"
                                            className="h-9 w-[132px] rounded-lg border border-[#c4c7c5] bg-white px-3 font-mono text-[13px] tracking-wider text-[#1f1f1f] outline-none transition-colors placeholder:font-sans placeholder:tracking-normal placeholder:text-[#747775] focus:border-[#0b57d0]"
                                        />
                                    )}
                                </div>
                            </section>

                            {error && (
                                <div className="mt-4 flex items-start gap-2 rounded-lg bg-[#fce8e6] px-3 py-2 text-[12px] leading-5 text-[#d93025]">
                                    <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                                    <span>{error}</span>
                                </div>
                            )}

                            <button
                                type="button"
                                onClick={() => void handleCreate()}
                                disabled={busy || bulkStarted}
                                className="mt-4 flex h-10 w-full items-center justify-center gap-2 rounded-full bg-[#0b57d0] text-[14px] font-medium text-white transition-all enabled:hover:bg-[#0a4cb5] enabled:hover:shadow-[0_1px_2px_rgba(60,64,67,0.3),0_1px_3px_1px_rgba(60,64,67,0.15)] disabled:cursor-not-allowed disabled:bg-[rgba(31,31,31,0.12)] disabled:text-[rgba(31,31,31,0.38)]"
                            >
                                {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Link2 className="h-4 w-4" />}
                                {isMulti && bulkStarted
                                    ? successCount === files.length
                                        ? `已创建 ${successCount} 个分享链接`
                                        : `已创建 ${successCount}/${files.length} 个，失败项可单条重试`
                                    : isMulti
                                      ? `创建 ${files.length} 个分享链接`
                                      : "创建分享链接"}
                            </button>
                            {progress && (
                                <p className="mt-2 text-center text-[12px] leading-5 text-[#747775]">
                                    正在创建 {progress.done}/{progress.total}…
                                </p>
                            )}

                            {/* 多选：本次逐文件创建结果（复制每个 / 复制全部 / 单项重试） */}
                            {isMulti ? (
                                <div>
                                    <div className="mt-6 h-px bg-[#e0e3e1]" />
                                    <div className="mt-4 flex items-center justify-between gap-2">
                                        <h3 className="text-[13px] font-medium text-[#1f1f1f]">
                                            本次创建的链接
                                        </h3>
                                        <div className="flex shrink-0 items-center gap-1">
                                            <span className="rounded-full bg-[#f0f4f9] px-2 py-0.5 text-[11px] font-medium text-[#444746]">
                                                {successCount}/{files.length}
                                            </span>
                                            {successCount > 0 && (
                                                <button
                                                    type="button"
                                                    onClick={() => void copyAllOutcomes()}
                                                    className="flex h-8 items-center gap-1 rounded-full px-3 text-[12px] font-medium text-[#0b57d0] transition-colors hover:bg-[rgba(11,87,208,0.08)]"
                                                >
                                                    {copiedId === "all" ? (
                                                        <Check className="h-3.5 w-3.5" />
                                                    ) : (
                                                        <Copy className="h-3.5 w-3.5" />
                                                    )}
                                                    {copiedId === "all" ? "已复制全部" : "复制全部"}
                                                </button>
                                            )}
                                        </div>
                                    </div>
                                    {outcomes.length === 0 ? (
                                        <div className="mt-3 flex flex-col items-center gap-1 rounded-2xl bg-[#f8fafd] px-4 py-7 text-center">
                                            <Link2 className="h-5 w-5 text-[#9aa0a6]" strokeWidth={1.6} />
                                            <p className="mt-1 text-[13px] text-[#444746]">
                                                点击上方按钮为选中的文件创建链接
                                            </p>
                                            <p className="text-[12px] text-[#747775]">
                                                每个文件一条独立分享链接，设置完全一致
                                            </p>
                                        </div>
                                    ) : (
                                        <ul className="mt-3 space-y-2">
                                            {outcomes.map((item) => {
                                                const url = item.token ? fullUrlFor(item.token) : "";
                                                const copyKey = `bulk-${item.uploadUuid}`;
                                                return (
                                                    <li
                                                        key={item.uploadUuid}
                                                        className="rounded-2xl border border-[#e0e3e1] px-3.5 py-3"
                                                    >
                                                        <div className="flex items-start gap-2">
                                                            <Link2
                                                                className="mt-1 h-4 w-4 shrink-0 text-[#747775]"
                                                                strokeWidth={1.8}
                                                            />
                                                            <div className="min-w-0 flex-1">
                                                                <p
                                                                    title={item.name}
                                                                    className="truncate text-[13px] leading-5 text-[#1f1f1f]"
                                                                >
                                                                    {item.name}
                                                                </p>
                                                                {url ? (
                                                                    <p
                                                                        title={url}
                                                                        className="mt-0.5 truncate text-[12px] leading-5 text-[#747775]"
                                                                    >
                                                                        {url}
                                                                    </p>
                                                                ) : item.detail ? (
                                                                    <p className="mt-0.5 text-[12px] leading-5 text-[#d93025]">
                                                                        {item.detail}
                                                                    </p>
                                                                ) : (
                                                                    <p className="mt-0.5 text-[12px] leading-5 text-[#747775]">
                                                                        待创建…
                                                                    </p>
                                                                )}
                                                            </div>
                                                            {url ? (
                                                                <button
                                                                    type="button"
                                                                    onClick={() => copyLink(copyKey, url)}
                                                                    className="flex h-8 shrink-0 items-center gap-1 rounded-full px-3 text-[12px] font-medium text-[#0b57d0] transition-colors hover:bg-[rgba(11,87,208,0.08)]"
                                                                >
                                                                    {copiedId === copyKey ? (
                                                                        <Check className="h-3.5 w-3.5" />
                                                                    ) : (
                                                                        <Copy className="h-3.5 w-3.5" />
                                                                    )}
                                                                    {copiedId === copyKey ? "已复制" : "复制"}
                                                                </button>
                                                            ) : !busy && item.detail ? (
                                                                <button
                                                                    type="button"
                                                                    onClick={() => void retryOutcome(item.uploadUuid)}
                                                                    className="h-8 shrink-0 rounded-full px-3 text-[12px] font-medium text-[#b06000] transition-colors hover:bg-[rgba(176,96,0,0.08)]"
                                                                >
                                                                    重试
                                                                </button>
                                                            ) : null}
                                                        </div>
                                                    </li>
                                                );
                                            })}
                                        </ul>
                                    )}
                                </div>
                            ) : (
                                <>
                            {/* 生效中的链接 */}
                            <div className="mt-6 h-px bg-[#e0e3e1]" />
                            <div className="mt-4 flex items-center justify-between">
                                <h3 className="text-[13px] font-medium text-[#1f1f1f]">生效中的链接</h3>
                                <span className="rounded-full bg-[#f0f4f9] px-2 py-0.5 text-[11px] font-medium text-[#444746]">
                                    {loadError ? "—" : shares.length}
                                </span>
                            </div>

                            <div className="mt-3">
                                {loading ? (
                                    <div className="flex items-center justify-center gap-2 py-6 text-[13px] text-[#747775]">
                                        <Loader2 className="h-4 w-4 animate-spin" />
                                        正在加载…
                                    </div>
                                ) : loadError ? (
                                    <div
                                        role="alert"
                                        className="flex flex-col items-center gap-2 rounded-2xl bg-[#fce8e6] px-4 py-6 text-center"
                                    >
                                        <AlertCircle className="h-5 w-5 text-[#d93025]" />
                                        <p className="text-[13px] leading-5 text-[#d93025]">
                                            分享链接加载失败：{loadError}
                                        </p>
                                        <button
                                            type="button"
                                            onClick={() => void refresh()}
                                            className="rounded-full px-3 py-1 text-[12px] font-medium text-[#0b57d0] transition-colors hover:bg-[rgba(11,87,208,0.08)]"
                                        >
                                            重试
                                        </button>
                                    </div>
                                ) : shares.length === 0 ? (
                                    <div className="flex flex-col items-center gap-1 rounded-2xl bg-[#f8fafd] px-4 py-7 text-center">
                                        <Link2 className="h-5 w-5 text-[#9aa0a6]" strokeWidth={1.6} />
                                        <p className="mt-1 text-[13px] text-[#444746]">还没有生效的分享链接</p>
                                        <p className="text-[12px] text-[#747775]">创建后可随时复制或撤销</p>
                                    </div>
                                ) : (
                                    <ul className="space-y-2">
                                        {shares.map((sh) => {
                                            const url = sh.shareToken ? fullUrlFor(sh.shareToken) : "";
                                            const banned = sh.moderationStatus === "banned";
                                            return (
                                                <li
                                                    key={sh.id}
                                                    className="rounded-2xl border border-[#e0e3e1] px-3.5 py-3"
                                                >
                                                    <div className="flex items-start gap-2">
                                                        <Link2
                                                            className="mt-1 h-4 w-4 shrink-0 text-[#747775]"
                                                            strokeWidth={1.8}
                                                        />
                                                        <span
                                                            title={url}
                                                            className="min-w-0 flex-1 truncate text-[13px] leading-5 text-[#1f1f1f]"
                                                        >
                                                            {url || "（无 token）"}
                                                        </span>
                                                        {newShareId === sh.id && (
                                                            <span className="shrink-0 rounded-full bg-[#e6f4ea] px-2 py-0.5 text-[11px] font-medium text-[#137333]">
                                                                新建
                                                            </span>
                                                        )}
                                                        {banned && (
                                                            <span className="shrink-0 rounded-full bg-[#fce8e6] px-2 py-0.5 text-[11px] font-medium text-[#d93025]">
                                                                已封禁
                                                            </span>
                                                        )}
                                                    </div>

                                                    {/* 提取码：明文可见可复制；legacy 哈希行 → 重设 */}
                                                    {sh.hasCode && (
                                                        <div className="mt-2 flex items-center gap-2 rounded-lg bg-[#f0f4f9] px-2.5 py-1.5">
                                                            <Lock
                                                                className="h-3.5 w-3.5 shrink-0 text-[#444746]"
                                                                strokeWidth={1.8}
                                                            />
                                                            {sh.extractionCode ? (
                                                                <>
                                                                    <span className="font-mono text-[12px] tracking-widest text-[#1f1f1f]">
                                                                        {sh.extractionCode}
                                                                    </span>
                                                                    <button
                                                                        type="button"
                                                                        onClick={() =>
                                                                            void copyLink(
                                                                                `code-${sh.id}`,
                                                                                sh.extractionCode ?? "",
                                                                            )
                                                                        }
                                                                        className="ml-auto flex items-center gap-1 rounded-full px-2 py-0.5 text-[12px] font-medium text-[#0b57d0] transition-colors hover:bg-[rgba(11,87,208,0.08)]"
                                                                    >
                                                                        {copiedId === `code-${sh.id}` ? (
                                                                            <Check className="h-3.5 w-3.5" />
                                                                        ) : (
                                                                            <Copy className="h-3.5 w-3.5" />
                                                                        )}
                                                                        {copiedId === `code-${sh.id}` ? "已复制" : "复制"}
                                                                    </button>
                                                                </>
                                                            ) : (
                                                                <button
                                                                    type="button"
                                                                    onClick={() => {
                                                                        setResetCodeId((cur) =>
                                                                            cur === sh.id ? null : sh.id,
                                                                        );
                                                                        setResetCodeValue("");
                                                                        setResetCodeError(null);
                                                                    }}
                                                                    className="text-[12px] text-[#b06000] hover:underline"
                                                                >
                                                                    提取码不可见（旧格式）—— 点击重设
                                                                </button>
                                                            )}
                                                        </div>
                                                    )}

                                                    {resetCodeId === sh.id && (
                                                        <div className="mt-2">
                                                            <div className="flex gap-2">
                                                                <input
                                                                    value={resetCodeValue}
                                                                    onChange={(e) => {
                                                                        setResetCodeValue(e.target.value);
                                                                        setResetCodeError(null);
                                                                    }}
                                                                    placeholder="新提取码（3-16 位字母/数字）"
                                                                    maxLength={16}
                                                                    aria-label="新提取码"
                                                                    onKeyDown={(e) => {
                                                                        if (
                                                                            e.key === "Enter" &&
                                                                            isValidShareCode(resetCodeValue) &&
                                                                            !busy
                                                                        ) {
                                                                            void handleResetCode(sh.id);
                                                                        }
                                                                    }}
                                                                    className="h-9 min-w-0 flex-1 rounded-lg border border-[#c4c7c5] bg-white px-3 text-[13px] text-[#1f1f1f] outline-none transition-colors placeholder:text-[#747775] focus:border-[#0b57d0]"
                                                                />
                                                                <button
                                                                    type="button"
                                                                    disabled={busy || !isValidShareCode(resetCodeValue)}
                                                                    onClick={() => void handleResetCode(sh.id)}
                                                                    className="h-9 shrink-0 rounded-full bg-[#d3e3fd] px-4 text-[13px] font-medium text-[#041e49] transition-colors enabled:hover:shadow-[0_1px_2px_rgba(60,64,67,0.3)] disabled:cursor-not-allowed disabled:opacity-50"
                                                                >
                                                                    保存
                                                                </button>
                                                            </div>
                                                            {resetCodeError && (
                                                                <p className="mt-1.5 text-[12px] leading-5 text-[#d93025]">
                                                                    {resetCodeError}
                                                                </p>
                                                            )}
                                                        </div>
                                                    )}

                                                    <div className="mt-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                                                        <span className="text-[12px] leading-5 text-[#747775]">
                                                            {sh.expiresAt
                                                                ? `至 ${new Date(sh.expiresAt).toLocaleDateString()}`
                                                                : "永久"}
                                                            {" · "}查看 {sh.viewCount} · 下载 {sh.downloadCount}
                                                        </span>
                                                        <div className="flex shrink-0 items-center gap-0.5">
                                                            {url && !banned && (
                                                                <button
                                                                    type="button"
                                                                    onClick={() => void copyLink(sh.id, url)}
                                                                    className="flex h-8 items-center gap-1 rounded-full px-3 text-[12px] font-medium text-[#0b57d0] transition-colors hover:bg-[rgba(11,87,208,0.08)]"
                                                                >
                                                                    {copiedId === sh.id ? (
                                                                        <Check className="h-3.5 w-3.5" />
                                                                    ) : (
                                                                        <Copy className="h-3.5 w-3.5" />
                                                                    )}
                                                                    {copiedId === sh.id ? "已复制" : "复制链接"}
                                                                </button>
                                                            )}
                                                            {revokeConfirmId === sh.id ? (
                                                                <>
                                                                    <button
                                                                        type="button"
                                                                        onClick={() => {
                                                                            setRevokeConfirmId(null);
                                                                            setRevokeError(null);
                                                                        }}
                                                                        disabled={busy}
                                                                        className="h-8 rounded-full px-3 text-[12px] font-medium text-[#444746] transition-colors hover:bg-[rgba(31,31,31,0.06)] disabled:cursor-not-allowed disabled:opacity-50"
                                                                    >
                                                                        取消
                                                                    </button>
                                                                    <button
                                                                        type="button"
                                                                        onClick={() => void handleRevoke(sh.id)}
                                                                        disabled={busy}
                                                                        className="h-8 rounded-full bg-[#d93025] px-3 text-[12px] font-medium text-white transition-colors hover:bg-[#b3261e] disabled:cursor-not-allowed disabled:opacity-50"
                                                                    >
                                                                        确认撤销
                                                                    </button>
                                                                </>
                                                            ) : (
                                                                <button
                                                                    type="button"
                                                                    onClick={() => {
                                                                        setError(null);
                                                                        setRevokeError(null);
                                                                        setRevokeConfirmId(sh.id);
                                                                    }}
                                                                    disabled={busy}
                                                                    className="h-8 rounded-full px-3 text-[12px] font-medium text-[#d93025] transition-colors hover:bg-[rgba(217,48,37,0.08)] disabled:cursor-not-allowed disabled:opacity-50"
                                                                >
                                                                    撤销
                                                                </button>
                                                            )}
                                                        </div>
                                                    </div>

                                                    {banned && sh.moderationReason && (
                                                        <p className="mt-1 text-[12px] leading-5 text-[#d93025]">
                                                            封禁原因：{sh.moderationReason}
                                                        </p>
                                                    )}
                                                    {revokeError?.id === sh.id && (
                                                        <p
                                                            role="alert"
                                                            className="mt-1 text-[12px] leading-5 text-[#d93025]"
                                                        >
                                                            撤销失败：{revokeError.message}
                                                        </p>
                                                    )}
                                                </li>
                                            );
                                        })}
                                    </ul>
                                )}
                            </div>
                                </>
                            )}
                        </div>
                    </motion.div>
                )}
            </AnimatePresence>
        </motion.div>
    );
}
