"use client";

/**
 * 「协作」Tab（plan/1.0.25 P2）：项目成员与角色 / 章节评论 / 只读分享链接。
 *
 * 后端：
 * - GET/POST /academic/projects/:id/members、DELETE .../members/:memberUid（仅 owner）
 * - GET/POST /academic/projects/:id/comments、POST .../comments/:id/resolve、DELETE ...
 * - GET/POST /academic/projects/:id/shares、DELETE .../shares/:token
 * - GET /academic/shared/:token 免登录公开读取（公开页面 /research/shared/:token）
 * 各分区独立降级：某个端点未启用只提示「后端未启用」，不影响其它分区。
 */
import { useCallback, useEffect, useState } from "react";
import {
    Check,
    Copy,
    ExternalLink,
    Link2,
    Loader2,
    MessageSquare,
    Plus,
    RefreshCw,
    ShieldOff,
    Trash2,
    UserPlus,
    Users,
} from "lucide-react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { buildShareUrl } from "@/lib/api/share";
import {
    academicApi,
    isEndpointUnavailable,
    requestErrorStatus,
    type AcademicDocumentSummary,
    type AcademicProjectComment,
    type AcademicProjectMember,
    type AcademicProjectRole,
    type AcademicProjectShare,
    type AcademicSection,
} from "@/lib/api";
import {
    ErrorBanner,
    SurfaceCard,
    copyText,
    formatDateTime,
} from "./research-ui";

const MEMBER_ROLE_OPTIONS: Array<{ value: Exclude<AcademicProjectRole, "owner">; label: string }> = [
    { value: "editor", label: "编辑（可改稿）" },
    { value: "reviewer", label: "评审（可筛选/评论）" },
    { value: "viewer", label: "只读" },
];

const ROLE_LABELS: Record<AcademicProjectRole, string> = {
    owner: "所有者",
    editor: "编辑",
    reviewer: "评审",
    viewer: "只读",
};

/**
 * 协作仓储当前按「项目 owner」取数：非 owner 成员访问成员/评论/分享端点会得到 404，
 * 旧后端未部署协作端点同样 404。两种都按「仅 owner / 未部署」的说明展示，不报成 bug。
 */
function collabNotFoundMessage(section: string): string {
    return `仅项目 owner 可查看/管理${section}（协作接口按 owner 取数）；非 owner 成员暂不可用，或该协作端点尚未部署。`;
}

export function CollabTab({ projectId }: { projectId: string }) {
    // ---- 成员 ----
    const [members, setMembers] = useState<AcademicProjectMember[]>([]);
    const [membersLoading, setMembersLoading] = useState(true);
    const [membersUnavailable, setMembersUnavailable] = useState(false);
    const [membersOwnerOnly, setMembersOwnerOnly] = useState(false);
    const [membersError, setMembersError] = useState<string | null>(null);
    const [inviteUid, setInviteUid] = useState("");
    const [inviteEmail, setInviteEmail] = useState("");
    const [inviteRole, setInviteRole] = useState<Exclude<AcademicProjectRole, "owner">>("editor");
    const [inviting, setInviting] = useState(false);
    const [pendingRemoveMember, setPendingRemoveMember] = useState<AcademicProjectMember | null>(null);

    // ---- 评论 ----
    const [documents, setDocuments] = useState<AcademicDocumentSummary[]>([]);
    const [documentId, setDocumentId] = useState<string>("");
    const [sections, setSections] = useState<AcademicSection[]>([]);
    const [sectionKey, setSectionKey] = useState<string>("");
    const [comments, setComments] = useState<AcademicProjectComment[]>([]);
    const [commentsLoading, setCommentsLoading] = useState(true);
    const [commentsUnavailable, setCommentsUnavailable] = useState(false);
    const [commentsOwnerOnly, setCommentsOwnerOnly] = useState(false);
    const [commentsError, setCommentsError] = useState<string | null>(null);
    const [commentDraft, setCommentDraft] = useState("");
    const [anchorDraft, setAnchorDraft] = useState("");
    const [commentBusy, setCommentBusy] = useState<string | null>(null);
    const [pendingDeleteComment, setPendingDeleteComment] = useState<AcademicProjectComment | null>(null);

    // ---- 分享 ----
    const [shares, setShares] = useState<AcademicProjectShare[]>([]);
    const [sharesLoading, setSharesLoading] = useState(true);
    const [sharesUnavailable, setSharesUnavailable] = useState(false);
    const [sharesOwnerOnly, setSharesOwnerOnly] = useState(false);
    const [sharesError, setSharesError] = useState<string | null>(null);
    const [ttlHours, setTtlHours] = useState("168");
    const [creatingShare, setCreatingShare] = useState(false);
    const [pendingRevokeShare, setPendingRevokeShare] = useState<AcademicProjectShare | null>(null);
    const [copyHint, setCopyHint] = useState<string | null>(null);

    const loadMembers = useCallback(async () => {
        setMembersLoading(true);
        setMembersError(null);
        try {
            setMembers(await academicApi.listMembers(projectId));
            setMembersUnavailable(false);
            setMembersOwnerOnly(false);
        } catch (e) {
            if (requestErrorStatus(e) === 404) setMembersOwnerOnly(true);
            else if (isEndpointUnavailable(e)) setMembersUnavailable(true);
            else setMembersError(e instanceof Error ? e.message : "加载成员失败");
        } finally {
            setMembersLoading(false);
        }
    }, [projectId]);

    const loadDocuments = useCallback(async () => {
        try {
            const list = await academicApi.listDocuments(projectId);
            setDocuments(list.documents);
        } catch {
            setDocuments([]);
        }
    }, [projectId]);

    const loadComments = useCallback(
        async (targetDocumentId?: string) => {
            setCommentsLoading(true);
            setCommentsError(null);
            try {
                setComments(
                    await academicApi.listComments(
                        projectId,
                        targetDocumentId || undefined,
                    ),
                );
                setCommentsUnavailable(false);
                setCommentsOwnerOnly(false);
            } catch (e) {
                if (requestErrorStatus(e) === 404) setCommentsOwnerOnly(true);
                else if (isEndpointUnavailable(e)) setCommentsUnavailable(true);
                else setCommentsError(e instanceof Error ? e.message : "加载评论失败");
            } finally {
                setCommentsLoading(false);
            }
        },
        [projectId],
    );

    const loadShares = useCallback(async () => {
        setSharesLoading(true);
        setSharesError(null);
        try {
            setShares(await academicApi.listShares(projectId));
            setSharesUnavailable(false);
            setSharesOwnerOnly(false);
        } catch (e) {
            if (requestErrorStatus(e) === 404) setSharesOwnerOnly(true);
            else if (isEndpointUnavailable(e)) setSharesUnavailable(true);
            else setSharesError(e instanceof Error ? e.message : "加载分享链接失败");
        } finally {
            setSharesLoading(false);
        }
    }, [projectId]);

    useEffect(() => {
        // eslint-disable-next-line react-hooks/set-state-in-effect -- 切换项目时清空协作数据
        setMembers([]);
        setComments([]);
        setShares([]);
        setDocumentId("");
        setSectionKey("");
        setCommentDraft("");
        setAnchorDraft("");
        setMembersUnavailable(false);
        setCommentsUnavailable(false);
        setSharesUnavailable(false);
        setMembersOwnerOnly(false);
        setCommentsOwnerOnly(false);
        setSharesOwnerOnly(false);
        void loadMembers();
        void loadDocuments();
        void loadComments();
        void loadShares();
    }, [loadMembers, loadDocuments, loadComments, loadShares]);

    // 选中文档后加载章节（用于评论定位）
    useEffect(() => {
        if (!documentId) {
            // eslint-disable-next-line react-hooks/set-state-in-effect -- 清空章节选择
            setSections([]);
            setSectionKey("");
            return;
        }
        let active = true;
        void (async () => {
            try {
                const result = await academicApi.getDocument(documentId);
                if (active) {
                    setSections(result.document.sections);
                    setSectionKey(result.document.sections[0]?.key ?? "");
                }
            } catch {
                if (active) {
                    setSections([]);
                    setSectionKey("");
                }
            }
        })();
        return () => {
            active = false;
        };
    }, [documentId]);

    function flash(message: string) {
        setCopyHint(message);
        window.setTimeout(() => setCopyHint(null), 3000);
    }

    async function inviteMember() {
        const uid = inviteUid.trim();
        const email = inviteEmail.trim();
        if (!uid) {
            setMembersError("请填写成员 UID（数字用户 id）；邮箱仅用于展示");
            return;
        }
        if (!/^\d+$/.test(uid)) {
            setMembersError("成员 UID 必须是数字用户 id（后端按 uid 精确匹配）");
            return;
        }
        setInviting(true);
        setMembersError(null);
        try {
            await academicApi.addMember(projectId, {
                ...(uid ? { uid } : {}),
                ...(email ? { email } : {}),
                role: inviteRole,
            });
            setInviteUid("");
            setInviteEmail("");
            flash("已添加成员");
            await loadMembers();
        } catch (e) {
            if (requestErrorStatus(e) === 404) setMembersOwnerOnly(true);
            else if (isEndpointUnavailable(e)) setMembersUnavailable(true);
            else setMembersError(e instanceof Error ? e.message : "添加成员失败");
        } finally {
            setInviting(false);
        }
    }

    async function removeMember(member: AcademicProjectMember) {
        setMembersError(null);
        try {
            await academicApi.removeMember(projectId, member.memberUid);
            setMembers((current) => current.filter((item) => item.memberUid !== member.memberUid));
            flash("已移除成员");
        } catch (e) {
            if (requestErrorStatus(e) === 404) setMembersOwnerOnly(true);
            else setMembersError(e instanceof Error ? e.message : "移除成员失败");
        } finally {
            setPendingRemoveMember(null);
        }
    }

    async function addComment() {
        const body = commentDraft.trim();
        if (!body) {
            setCommentsError("评论内容不能为空");
            return;
        }
        setCommentBusy("add");
        setCommentsError(null);
        try {
            const created = await academicApi.addComment(projectId, {
                ...(documentId ? { documentId } : {}),
                ...(sectionKey ? { sectionKey } : {}),
                ...(anchorDraft.trim() ? { anchor: anchorDraft.trim() } : {}),
                body,
            });
            setComments((current) => [created, ...current]);
            setCommentDraft("");
            setAnchorDraft("");
            flash("评论已发布");
        } catch (e) {
            if (requestErrorStatus(e) === 404) setCommentsOwnerOnly(true);
            else if (isEndpointUnavailable(e)) setCommentsUnavailable(true);
            else setCommentsError(e instanceof Error ? e.message : "发布评论失败");
        } finally {
            setCommentBusy(null);
        }
    }

    async function toggleComment(comment: AcademicProjectComment) {
        setCommentBusy(`resolve-${comment.id}`);
        setCommentsError(null);
        try {
            const updated = await academicApi.resolveComment(projectId, comment.id, !comment.resolved);
            setComments((current) =>
                current.map((item) =>
                    item.id === comment.id
                        ? { ...item, resolved: updated?.resolved ?? !comment.resolved }
                        : item,
                ),
            );
        } catch (e) {
            if (requestErrorStatus(e) === 404) setCommentsOwnerOnly(true);
            else setCommentsError(e instanceof Error ? e.message : "更新评论状态失败");
        } finally {
            setCommentBusy(null);
        }
    }

    async function deleteComment(comment: AcademicProjectComment) {
        setCommentBusy(`delete-${comment.id}`);
        setCommentsError(null);
        try {
            await academicApi.deleteComment(projectId, comment.id);
            setComments((current) => current.filter((item) => item.id !== comment.id));
        } catch (e) {
            if (requestErrorStatus(e) === 404) setCommentsOwnerOnly(true);
            else setCommentsError(e instanceof Error ? e.message : "删除评论失败");
        } finally {
            setPendingDeleteComment(null);
            setCommentBusy(null);
        }
    }

    async function createShare() {
        setCreatingShare(true);
        setSharesError(null);
        try {
            const hours = ttlHours.trim() ? Number.parseInt(ttlHours.trim(), 10) : undefined;
            if (hours !== undefined && (!Number.isFinite(hours) || hours < 1 || hours > 8760)) {
                setSharesError("有效期必须是 1-8760 小时（留空 = 后端默认）");
                return;
            }
            const share = await academicApi.createShare(projectId, hours);
            setShares((current) => [share, ...current]);
            flash("已创建只读分享链接");
        } catch (e) {
            if (requestErrorStatus(e) === 404) setSharesOwnerOnly(true);
            else if (isEndpointUnavailable(e)) setSharesUnavailable(true);
            else setSharesError(e instanceof Error ? e.message : "创建分享链接失败");
        } finally {
            setCreatingShare(false);
        }
    }

    async function revokeShare(share: AcademicProjectShare) {
        setSharesError(null);
        try {
            await academicApi.revokeShare(projectId, share.token);
            setShares((current) => current.filter((item) => item.token !== share.token));
            flash("已撤销分享链接");
        } catch (e) {
            if (requestErrorStatus(e) === 404) setSharesOwnerOnly(true);
            else setSharesError(e instanceof Error ? e.message : "撤销分享链接失败");
        } finally {
            setPendingRevokeShare(null);
        }
    }

    async function copyShareLink(share: AcademicProjectShare) {
        // 公开页面链接（部署域名/公网 IP 优先），访客免登录只读查看快照。
        const url = await buildShareUrl(academicApi.sharedPagePath(share.token));
        const ok = await copyText(url);
        flash(ok ? "已复制公开只读页面链接" : "复制失败，请手动复制 token");
    }

    const visibleComments = documentId
        ? comments.filter((comment) => !comment.documentId || comment.documentId === documentId)
        : comments;

    return (
        <div className="space-y-4">
            {copyHint && (
                <div className="flex items-start gap-2 rounded-lg border-l-2 border-success bg-success/5 px-3 py-2.5 text-[12px] text-success">
                    <Check className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <span className="min-w-0 flex-1 break-words">{copyHint}</span>
                </div>
            )}

            {/* 成员 */}
            <SurfaceCard className="p-0">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle px-4 py-3">
                    <h3 className="flex items-center gap-1.5 text-[14px] font-semibold text-foreground">
                        <Users className="h-4 w-4" />
                        项目成员
                        {!membersUnavailable && (
                            <span className="text-[11px] font-normal text-tertiary">{members.length} 人</span>
                        )}
                    </h3>
                    <button
                        type="button"
                        onClick={() => void loadMembers()}
                        disabled={membersLoading}
                        className="inline-flex items-center gap-1 rounded-full border border-border px-3 py-1 text-[11px] font-medium text-secondary transition-colors hover:bg-border-subtle hover:text-foreground disabled:opacity-40"
                    >
                        <RefreshCw className={`h-3 w-3 ${membersLoading ? "animate-spin" : ""}`} />
                        刷新
                    </button>
                </div>

                {membersUnavailable ? (
                    <p className="px-4 py-3 text-[11px] text-tertiary">
                        成员协作后端未启用（端点不存在或服务未部署）。
                    </p>
                ) : membersOwnerOnly ? (
                    <p className="px-4 py-3 text-[11px] text-tertiary">
                        {collabNotFoundMessage("项目成员")}
                    </p>
                ) : (
                    <div className="space-y-3 px-4 py-3">
                        {membersError && <ErrorBanner message={membersError} />}
                        {membersLoading ? (
                            <div className="flex items-center gap-1.5 text-[12px] text-secondary">
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                加载成员…
                            </div>
                        ) : members.length === 0 ? (
                            <p className="text-[12px] text-tertiary">还没有成员（owner 由项目创建者隐式持有）。</p>
                        ) : (
                            <ul className="space-y-1.5">
                                {members.map((member) => (
                                    <li
                                        key={member.id ?? member.memberUid}
                                        className="flex flex-wrap items-center gap-2 rounded-lg border border-border-subtle px-2.5 py-2"
                                    >
                                        <span className="font-mono text-[11px] text-foreground">
                                            {member.memberUid}
                                        </span>
                                        {member.email && (
                                            <span className="text-[11px] text-secondary">{member.email}</span>
                                        )}
                                        <span className="rounded-full bg-border-subtle px-1.5 py-0.5 text-[10px] text-secondary">
                                            {ROLE_LABELS[member.role] ?? member.role}
                                        </span>
                                        {member.createdAt && (
                                            <span className="text-[10px] text-tertiary">
                                                加入于 {formatDateTime(member.createdAt)}
                                            </span>
                                        )}
                                        <span className="flex-1" />
                                        {member.role !== "owner" && (
                                            <button
                                                type="button"
                                                onClick={() => setPendingRemoveMember(member)}
                                                className="inline-flex items-center gap-1 rounded-full border border-border px-2.5 py-0.5 text-[10px] font-medium text-secondary transition-colors hover:bg-danger/10 hover:text-danger"
                                            >
                                                <ShieldOff className="h-2.5 w-2.5" />
                                                移除
                                            </button>
                                        )}
                                    </li>
                                ))}
                            </ul>
                        )}

                        <div className="flex flex-col gap-2 rounded-lg border border-border-subtle bg-border-subtle/20 p-2.5 sm:flex-row sm:items-end">
                            <label className="min-w-0 flex-1 text-[11px] text-secondary">
                                成员 UID（数字用户 id） <span className="text-danger">*</span>
                                <input
                                    value={inviteUid}
                                    onChange={(e) => setInviteUid(e.target.value)}
                                    disabled={inviting}
                                    placeholder="例如 123456"
                                    className="field mt-1 h-8 w-full py-0 font-mono text-[12px]"
                                />
                            </label>
                            <label className="min-w-0 flex-1 text-[11px] text-secondary">
                                邮箱（可选，仅展示）
                                <input
                                    value={inviteEmail}
                                    onChange={(e) => setInviteEmail(e.target.value)}
                                    disabled={inviting}
                                    placeholder="name@example.com"
                                    className="field mt-1 h-8 w-full py-0 text-[12px]"
                                />
                            </label>
                            <label className="text-[11px] text-secondary">
                                角色
                                <select
                                    value={inviteRole}
                                    onChange={(e) =>
                                        setInviteRole(e.target.value as Exclude<AcademicProjectRole, "owner">)
                                    }
                                    disabled={inviting}
                                    className="field mt-1 h-8 w-full min-w-[130px] py-0 text-[12px]"
                                >
                                    {MEMBER_ROLE_OPTIONS.map((option) => (
                                        <option key={option.value} value={option.value}>
                                            {option.label}
                                        </option>
                                    ))}
                                </select>
                            </label>
                            <button
                                type="button"
                                onClick={() => void inviteMember()}
                                disabled={inviting}
                                className="inline-flex h-8 shrink-0 items-center justify-center gap-1 rounded-full bg-accent px-3 text-[11px] font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-40"
                            >
                                {inviting ? (
                                    <Loader2 className="h-3 w-3 animate-spin" />
                                ) : (
                                    <UserPlus className="h-3 w-3" />
                                )}
                                邀请成员
                            </button>
                        </div>
                        <p className="text-[10px] text-tertiary">
                            仅项目 owner 可增删成员；编辑/评审/只读权限由后端在对应端点校验。
                        </p>
                    </div>
                )}
            </SurfaceCard>

            {/* 章节评论 */}
            <SurfaceCard className="p-0">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle px-4 py-3">
                    <h3 className="flex items-center gap-1.5 text-[14px] font-semibold text-foreground">
                        <MessageSquare className="h-4 w-4" />
                        章节评论
                        {!commentsUnavailable && (
                            <span className="text-[11px] font-normal text-tertiary">{visibleComments.length} 条</span>
                        )}
                    </h3>
                    <div className="flex items-center gap-1.5">
                        <select
                            value={documentId}
                            onChange={(e) => {
                                setDocumentId(e.target.value);
                                void loadComments(e.target.value || undefined);
                            }}
                            aria-label="按文档筛选评论"
                            className="field h-8 max-w-[220px] py-0 text-[11px]"
                        >
                            <option value="">全部文档</option>
                            {documents.map((doc) => (
                                <option key={doc.id} value={doc.id}>
                                    {doc.title}
                                </option>
                            ))}
                        </select>
                        <button
                            type="button"
                            onClick={() => void loadComments(documentId || undefined)}
                            disabled={commentsLoading}
                            className="inline-flex items-center gap-1 rounded-full border border-border px-2.5 py-1 text-[11px] font-medium text-secondary transition-colors hover:bg-border-subtle hover:text-foreground disabled:opacity-40"
                        >
                            <RefreshCw className={`h-3 w-3 ${commentsLoading ? "animate-spin" : ""}`} />
                        </button>
                    </div>
                </div>

                {commentsUnavailable ? (
                    <p className="px-4 py-3 text-[11px] text-tertiary">
                        评论后端未启用（端点不存在或服务未部署）。
                    </p>
                ) : commentsOwnerOnly ? (
                    <p className="px-4 py-3 text-[11px] text-tertiary">
                        {collabNotFoundMessage("章节评论")}
                    </p>
                ) : (
                    <div className="space-y-3 px-4 py-3">
                        {commentsError && <ErrorBanner message={commentsError} />}
                        {commentsLoading ? (
                            <div className="flex items-center gap-1.5 text-[12px] text-secondary">
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                加载评论…
                            </div>
                        ) : visibleComments.length === 0 ? (
                            <p className="text-[12px] text-tertiary">暂无评论。</p>
                        ) : (
                            <ul className="space-y-1.5">
                                {visibleComments.map((comment) => {
                                    const doc = documents.find((item) => item.id === comment.documentId);
                                    return (
                                        <li
                                            key={comment.id}
                                            className={`rounded-lg border px-2.5 py-2 ${
                                                comment.resolved
                                                    ? "border-border-subtle bg-border-subtle/30"
                                                    : "border-border-subtle"
                                            }`}
                                        >
                                            <div className="flex flex-wrap items-center gap-1.5 text-[10px] text-tertiary">
                                                <span className="font-mono">{comment.authorUid ?? "成员"}</span>
                                                {comment.documentId && (
                                                    <span>
                                                        {doc?.title ?? "文档"} · {comment.sectionKey ?? "未指定章节"}
                                                    </span>
                                                )}
                                                {comment.resolved && (
                                                    <span className="rounded-full bg-success/10 px-1.5 py-0.5 text-success">
                                                        已解决
                                                    </span>
                                                )}
                                                {comment.createdAt && <span>{formatDateTime(comment.createdAt)}</span>}
                                            </div>
                                            {comment.anchor && (
                                                <p className="mt-0.5 border-l-2 border-border pl-2 text-[10px] text-tertiary">
                                                    原文：{comment.anchor}
                                                </p>
                                            )}
                                            <p className="mt-0.5 whitespace-pre-wrap break-words text-[12px] text-foreground">
                                                {comment.body}
                                            </p>
                                            <div className="mt-1 flex items-center gap-1.5">
                                                <button
                                                    type="button"
                                                    onClick={() => void toggleComment(comment)}
                                                    disabled={commentBusy !== null}
                                                    className="inline-flex items-center gap-1 rounded-full border border-border px-2 py-0.5 text-[10px] font-medium text-secondary transition-colors hover:bg-border-subtle hover:text-foreground disabled:opacity-40"
                                                >
                                                    {commentBusy === `resolve-${comment.id}` ? (
                                                        <Loader2 className="h-2.5 w-2.5 animate-spin" />
                                                    ) : (
                                                        <Check className="h-2.5 w-2.5" />
                                                    )}
                                                    {comment.resolved ? "重新打开" : "标记解决"}
                                                </button>
                                                <button
                                                    type="button"
                                                    onClick={() => setPendingDeleteComment(comment)}
                                                    disabled={commentBusy !== null}
                                                    className="inline-flex items-center gap-1 rounded-full border border-border px-2 py-0.5 text-[10px] font-medium text-secondary transition-colors hover:bg-danger/10 hover:text-danger disabled:opacity-40"
                                                >
                                                    <Trash2 className="h-2.5 w-2.5" />
                                                    删除
                                                </button>
                                            </div>
                                        </li>
                                    );
                                })}
                            </ul>
                        )}

                        <div className="space-y-2 rounded-lg border border-border-subtle bg-border-subtle/20 p-2.5">
                            <div className="flex flex-col gap-2 sm:flex-row">
                                <label className="min-w-0 flex-1 text-[11px] text-secondary">
                                    文档
                                    <select
                                        value={documentId}
                                        onChange={(e) => setDocumentId(e.target.value)}
                                        disabled={commentBusy !== null}
                                        className="field mt-1 h-8 w-full py-0 text-[12px]"
                                    >
                                        <option value="">不指定文档（项目级评论）</option>
                                        {documents.map((doc) => (
                                            <option key={doc.id} value={doc.id}>
                                                {doc.title}
                                            </option>
                                        ))}
                                    </select>
                                </label>
                                <label className="min-w-0 flex-1 text-[11px] text-secondary">
                                    章节
                                    <select
                                        value={sectionKey}
                                        onChange={(e) => setSectionKey(e.target.value)}
                                        disabled={!documentId || commentBusy !== null}
                                        className="field mt-1 h-8 w-full py-0 text-[12px]"
                                    >
                                        <option value="">不指定章节</option>
                                        {sections.map((section) => (
                                            <option key={section.key} value={section.key}>
                                                {section.title}
                                            </option>
                                        ))}
                                    </select>
                                </label>
                            </div>
                            <label className="block text-[11px] text-secondary">
                                选中文本锚点（可选）
                                <input
                                    value={anchorDraft}
                                    onChange={(e) => setAnchorDraft(e.target.value)}
                                    disabled={commentBusy !== null}
                                    maxLength={300}
                                    placeholder="粘贴需要讨论的原句"
                                    className="field mt-1 h-8 w-full py-0 text-[12px]"
                                />
                            </label>
                            <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
                                <label className="min-w-0 flex-1 text-[11px] text-secondary">
                                    评论内容
                                    <textarea
                                        value={commentDraft}
                                        onChange={(e) => setCommentDraft(e.target.value)}
                                        disabled={commentBusy !== null}
                                        rows={2}
                                        maxLength={2000}
                                        placeholder="例如：这里的统计方法需要补充效应量说明"
                                        className="field mt-1 w-full resize-y py-1.5 text-[12px]"
                                    />
                                </label>
                                <button
                                    type="button"
                                    onClick={() => void addComment()}
                                    disabled={commentBusy !== null || !commentDraft.trim()}
                                    className="inline-flex h-8 shrink-0 items-center justify-center gap-1 rounded-full bg-accent px-3 text-[11px] font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-40"
                                >
                                    {commentBusy === "add" ? (
                                        <Loader2 className="h-3 w-3 animate-spin" />
                                    ) : (
                                        <Plus className="h-3 w-3" />
                                    )}
                                    发表评论
                                </button>
                            </div>
                        </div>
                    </div>
                )}
            </SurfaceCard>

            {/* 只读分享 */}
            <SurfaceCard className="p-0">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle px-4 py-3">
                    <h3 className="flex items-center gap-1.5 text-[14px] font-semibold text-foreground">
                        <Link2 className="h-4 w-4" />
                        只读分享链接
                        {!sharesUnavailable && (
                            <span className="text-[11px] font-normal text-tertiary">{shares.length} 个</span>
                        )}
                    </h3>
                    <div className="flex items-center gap-1.5">
                        <input
                            value={ttlHours}
                            onChange={(e) => setTtlHours(e.target.value.replace(/[^0-9]/g, ""))}
                            placeholder="有效小时（空=默认）"
                            aria-label="分享有效期（小时）"
                            className="field h-8 w-[170px] py-0 text-[11px]"
                        />
                        <button
                            type="button"
                            onClick={() => void createShare()}
                            disabled={creatingShare || sharesUnavailable}
                            className="inline-flex items-center gap-1 rounded-full bg-foreground px-3 py-1 text-[11px] font-medium text-surface transition-opacity hover:opacity-90 disabled:opacity-40"
                        >
                            {creatingShare ? (
                                <Loader2 className="h-3 w-3 animate-spin" />
                            ) : (
                                <Plus className="h-3 w-3" />
                            )}
                            创建分享链接
                        </button>
                    </div>
                </div>

                {sharesUnavailable ? (
                    <p className="px-4 py-3 text-[11px] text-tertiary">
                        分享链接后端未启用（端点不存在或服务未部署）。
                    </p>
                ) : sharesOwnerOnly ? (
                    <p className="px-4 py-3 text-[11px] text-tertiary">
                        {collabNotFoundMessage("只读分享链接")}
                    </p>
                ) : (
                    <div className="space-y-2 px-4 py-3">
                        {sharesError && <ErrorBanner message={sharesError} />}
                        {sharesLoading ? (
                            <div className="flex items-center gap-1.5 text-[12px] text-secondary">
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                加载分享链接…
                            </div>
                        ) : shares.length === 0 ? (
                            <p className="text-[12px] text-tertiary">还没有分享链接。</p>
                        ) : (
                            <ul className="space-y-1.5">
                                {shares.map((share) => (
                                    <li
                                        key={share.token}
                                        className="flex flex-wrap items-center gap-2 rounded-lg border border-border-subtle px-2.5 py-2"
                                    >
                                        <span className="font-mono text-[11px] text-foreground">{share.token}</span>
                                        <span className="text-[10px] text-tertiary">
                                            {share.createdAt ? `创建于 ${formatDateTime(share.createdAt)}` : ""}
                                            {share.expiresAt
                                                ? ` · 过期 ${formatDateTime(share.expiresAt)}`
                                                : " · 永不过期"}
                                        </span>
                                        <span className="flex-1" />
                                        <button
                                            type="button"
                                            onClick={() => void copyShareLink(share)}
                                            className="inline-flex items-center gap-1 rounded-full border border-border px-2.5 py-0.5 text-[10px] font-medium text-secondary transition-colors hover:bg-border-subtle hover:text-foreground"
                                        >
                                            <Copy className="h-2.5 w-2.5" />
                                            复制链接
                                        </button>
                                        <a
                                            href={academicApi.sharedPagePath(share.token)}
                                            target="_blank"
                                            rel="noopener noreferrer"
                                            className="inline-flex items-center gap-1 rounded-full border border-border px-2.5 py-0.5 text-[10px] font-medium text-secondary transition-colors hover:bg-border-subtle hover:text-foreground"
                                        >
                                            <ExternalLink className="h-2.5 w-2.5" />
                                            打开页面
                                        </a>
                                        <button
                                            type="button"
                                            onClick={() => setPendingRevokeShare(share)}
                                            className="inline-flex items-center gap-1 rounded-full border border-border px-2.5 py-0.5 text-[10px] font-medium text-secondary transition-colors hover:bg-danger/10 hover:text-danger"
                                        >
                                            撤销
                                        </button>
                                    </li>
                                ))}
                            </ul>
                        )}
                        <p className="text-[10px] text-tertiary">
                            分享链接为只读公开页面（/research/shared/:token，免登录），只展示项目标题/阶段/
                            稿件章节/文献摘要，不含 uid、成员、评论、动态与计划。
                        </p>
                    </div>
                )}
            </SurfaceCard>

            <ConfirmDialog
                open={pendingRemoveMember !== null}
                title="移除成员"
                message={
                    pendingRemoveMember
                        ? `确认移除成员 ${pendingRemoveMember.memberUid}？其将失去该项目访问权限。`
                        : undefined
                }
                confirmLabel="移除"
                danger
                onCancel={() => setPendingRemoveMember(null)}
                onConfirm={() => {
                    const target = pendingRemoveMember;
                    if (target) void removeMember(target);
                }}
            />
            <ConfirmDialog
                open={pendingDeleteComment !== null}
                title="删除评论"
                message="确认删除该评论？此操作不可撤销。"
                confirmLabel="删除"
                danger
                busy={commentBusy !== null}
                onCancel={() => setPendingDeleteComment(null)}
                onConfirm={() => {
                    const target = pendingDeleteComment;
                    if (target) void deleteComment(target);
                }}
            />
            <ConfirmDialog
                open={pendingRevokeShare !== null}
                title="撤销分享链接"
                message="撤销后该链接立即失效，不可恢复。"
                confirmLabel="撤销"
                danger
                onCancel={() => setPendingRevokeShare(null)}
                onConfirm={() => {
                    const target = pendingRevokeShare;
                    if (target) void revokeShare(target);
                }}
            />
        </div>
    );
}
