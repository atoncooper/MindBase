"use client";

/**
 * 文献库 Tab（1.0.25 科研 P1）：顶部紧凑摘要栏 + 4 个内部子 Tab。
 *
 * - 项目文献：关键词/核验/阅读状态/筛选状态过滤 + 排序 + 分页；行内聚合操作
 *   （核验 / 引用图 / 质量 / 筛选 / 删除）与状态徽标。
 * - 在线检索：六源多选检索、候选入库、手动添加、保存检索式。
 * - 综述筛选：纳排标准 + 双人 reviewer + PRISMA 计数（每条文献判定在「项目文献」行「更多 → 筛选」）。
 * - 全局文献库：跨项目复用 / 导出 / 粘贴导入（GlobalLibraryPanel）。
 *
 * 引用纪律与后端一致：检索命中的候选一律未核验，只有「核验」成功
 * （Crossref 命中且标题一致）才显示已核验；正文只应引用库内 citeKey。
 * 项目文献库一次最多加载 1000 篇用于本地筛选/统计；超过时提示并仍可按服务端分页浏览。
 */
import { useCallback, useEffect, useMemo, useState, type MouseEvent as ReactMouseEvent } from "react";
import {
    AlertCircle,
    BookOpen,
    Check,
    ChevronDown,
    ChevronLeft,
    ChevronRight,
    ClipboardList,
    Copy,
    Download,
    ExternalLink,
    FileText,
    Filter,
    Gauge,
    Globe,
    Library,
    Loader2,
    Network,
    Plus,
    Search,
    ShieldCheck,
    Sparkles,
    Trash2,
    Wand2,
} from "lucide-react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import {
    academicApi,
    aiFailureMessage,
    aiUnavailableMessage,
    hasLiteratureFullText,
    isEndpointUnavailable,
    type AcademicLiteratureEntry,
    type AcademicLiteratureHit,
    type AcademicQualityAppraisal,
    type AcademicScreeningDecision,
    type AcademicScreeningDecisionValue,
    type AcademicSearchSource,
} from "@/lib/api";
import {
    ErrorBanner,
    LITERATURE_SOURCE_LABELS,
    LoadingBlock,
    Modal,
    Pill,
    SEARCH_SOURCE_OPTIONS,
    copyText,
    downloadText,
} from "./research-ui";
import { SavedSearchPanel } from "./saved-search-panel";
import { ScreeningPanel } from "./screening-panel";
import { DecisionPill, ScreeningDecisionDialog } from "./screening-decision-dialog";
import { QualityAppraisalDialog } from "./quality-appraisal-dialog";
import { CitationGraphDialog } from "./citation-graph-dialog";
import { GlobalLibraryPanel } from "./global-library-panel";
import {
    AiLiteratureSummaryDialog,
    abstractSourceLabel,
    fullTextFetchedHint,
    hasMeaningfulAiSummaryText,
    AiSavedLiteratureSummaryDialog,
    AiScreeningSuggestionsDialog,
    AiSearchStrategyDialog,
} from "./ai-literature-dialogs";
import { AiLiteratureBatchSummaryDialog } from "./ai-literature-summary-batch-dialog";
import { LiteratureReaderDialog } from "./literature-reader-dialog";

const PAGE_SIZE = 20;
/** 项目文献本地筛选/统计一次最多加载的条数（每请求 100，最多 10 次）。 */
const MAX_LOADED_ENTRIES = 1000;
const SERVER_PAGE_SIZE = 100;

/** 默认多源检索源（后端默认也是 crossref + openalex，这里额外带上 arXiv）。 */
const DEFAULT_SEARCH_SOURCES: AcademicSearchSource[] = ["crossref", "openalex", "arxiv"];

const DECISION_LABELS: Record<AcademicScreeningDecisionValue, string> = {
    include: "纳入",
    exclude: "排除",
    maybe: "待定",
};

const READING_LABELS: Record<"unread" | "reading" | "read", string> = {
    unread: "未读",
    reading: "在读",
    read: "已读",
};

type LiteratureSection = "project" | "online" | "screening" | "global";
type VerifiedFilter = "all" | "verified" | "unverified";
type ReadingFilter = "all" | "unread" | "reading" | "read";
type ScreeningFilter = "all" | "include" | "maybe" | "exclude" | "none";
type SortBy = "recent" | "year";

const SECTION_TABS: Array<{ id: LiteratureSection; label: string; icon: typeof BookOpen }> = [
    { id: "project", label: "项目文献", icon: BookOpen },
    { id: "online", label: "在线检索", icon: Search },
    { id: "screening", label: "综述筛选", icon: ClipboardList },
    { id: "global", label: "全局文献库", icon: Library },
];

/** 同一条文献同一阶段同一 reviewer 只保留最新判定。 */
function upsertDecision(
    list: AcademicScreeningDecision[],
    next: AcademicScreeningDecision,
): AcademicScreeningDecision[] {
    const index = list.findIndex(
        (item) =>
            item.literatureId === next.literatureId &&
            item.stage === next.stage &&
            (item.reviewerUid ?? "") === (next.reviewerUid ?? ""),
    );
    if (index < 0) return [next, ...list];
    const copy = [...list];
    copy[index] = next;
    return copy;
}

function authorsLine(authors: string[]): string {
    if (authors.length === 0) return "作者未知";
    const shown = authors.slice(0, 6).join(", ");
    return authors.length > 6 ? showedMore(shown) : shown;
}

function showedMore(text: string): string {
    return text + " 等";
}

function readingStatusOf(entry: AcademicLiteratureEntry): "unread" | "reading" | "read" {
    return entry.readingStatus ?? "unread";
}

export function LiteratureTab({
    projectId,
    onChanged,
}: {
    projectId: string;
    onChanged: () => Promise<void>;
}) {
    const [allEntries, setAllEntries] = useState<AcademicLiteratureEntry[]>([]);
    const [total, setTotal] = useState(0);
    const [truncated, setTruncated] = useState(false);
    const [offset, setOffset] = useState(0);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [notice, setNotice] = useState<string | null>(null);
    /** 顶部提示条语义：success = 成功；warning = 未补全 / 未找到等非成功结果 */
    const [noticeTone, setNoticeTone] = useState<"success" | "warning">("success");
    const [busy, setBusy] = useState<string | null>(null);

    // 内部子 Tab
    const [section, setSection] = useState<LiteratureSection>("project");

    // 项目文献：本地过滤 / 排序
    const [libraryQuery, setLibraryQuery] = useState("");
    const [verifiedFilter, setVerifiedFilter] = useState<VerifiedFilter>("all");
    const [readingFilter, setReadingFilter] = useState<ReadingFilter>("all");
    const [screeningFilter, setScreeningFilter] = useState<ScreeningFilter>("all");
    const [sortBy, setSortBy] = useState<SortBy>("recent");

    // 在线检索（P1：六源多选）
    const [keyword, setKeyword] = useState("");
    const [sources, setSources] = useState<AcademicSearchSource[]>(DEFAULT_SEARCH_SOURCES);
    const [searching, setSearching] = useState(false);
    const [searchError, setSearchError] = useState<string | null>(null);
    const [searchNote, setSearchNote] = useState<string | null>(null);
    const [hits, setHits] = useState<AcademicLiteratureHit[]>([]);
    const [searched, setSearched] = useState(false);

    // 系统综述（P1）：筛选判定（每条文献 include/exclude/maybe + 排除原因）
    const [decisions, setDecisions] = useState<AcademicScreeningDecision[]>([]);
    const [decisionsUnavailable, setDecisionsUnavailable] = useState(false);
    const [screeningRefreshToken, setScreeningRefreshToken] = useState(0);
    const [decisionEntry, setDecisionEntry] = useState<AcademicLiteratureEntry | null>(null);
    const [decisionDialogOpen, setDecisionDialogOpen] = useState(false);

    // 质量评价（P1）：自定义维度 0-5 + 总评 + 备注，列表展示已有评价
    const [qualityAppraisals, setQualityAppraisals] = useState<AcademicQualityAppraisal[]>([]);
    const [qualityUnavailable, setQualityUnavailable] = useState(false);
    const [qualityEntry, setQualityEntry] = useState<AcademicLiteratureEntry | null>(null);
    const [qualityDialogOpen, setQualityDialogOpen] = useState(false);

    // 引用图（P1）：DOI → OpenAlex 被引 / 参考文献 / 相关工作
    const [citationEntry, setCitationEntry] = useState<AcademicLiteratureEntry | null>(null);
    const [citationOpen, setCitationOpen] = useState(false);

    // AI 科研助手（plan/1.0.27）：检索式 / 总结 / 筛选建议（输出只读，采纳才落库）
    const [aiStrategyOpen, setAiStrategyOpen] = useState(false);
    const [aiSummaryEntry, setAiSummaryEntry] = useState<AcademicLiteratureEntry | null>(null);
    const [aiSummaryOpen, setAiSummaryOpen] = useState(false);
    const [aiScreeningOpen, setAiScreeningOpen] = useState(false);
    // AI 总结持久化（plan/1.0.28）：批量总结未总结文献 + 已保存总结查看
    const [aiBatchOpen, setAiBatchOpen] = useState(false);
    const [savedSummaryEntry, setSavedSummaryEntry] = useState<AcademicLiteratureEntry | null>(null);
    // 阅读弹窗（plan/1.0.29）：行主操作「阅读」按 id 拉取单篇详情（含全文正文）
    const [readerEntry, setReaderEntry] = useState<AcademicLiteratureEntry | null>(null);
    const [readerOpen, setReaderOpen] = useState(false);

    // 手动添加
    const [manualOpen, setManualOpen] = useState(false);
    const [manualTitle, setManualTitle] = useState("");
    const [manualAuthors, setManualAuthors] = useState("");
    const [manualYear, setManualYear] = useState("");
    const [manualVenue, setManualVenue] = useState("");
    const [manualDoi, setManualDoi] = useState("");
    const [manualUrl, setManualUrl] = useState("");

    // 删除确认 / 导出
    const [pendingDelete, setPendingDelete] = useState<AcademicLiteratureEntry | null>(null);
    const [exportText, setExportText] = useState<string | null>(null);
    const [copyHint, setCopyHint] = useState<string | null>(null);

    /**
     * 加载项目文献库：循环服务端分页（每页 100）直到拿全或达到 1000 条上限。
     * 拿全后才能做本地关键词/状态过滤、排序与摘要统计；服务端分页仍保留在
     * 超过上限时作为提示依据（导出/检索本身不受影响）。
     */
    const load = useCallback(async () => {
        setLoading(true);
        setError(null);
        try {
            const collected: AcademicLiteratureEntry[] = [];
            let serverTotal = 0;
            let fetchOffset = 0;
            for (let request = 0; request < MAX_LOADED_ENTRIES / SERVER_PAGE_SIZE; request += 1) {
                const page = await academicApi.listLiterature(projectId, {
                    limit: SERVER_PAGE_SIZE,
                    offset: fetchOffset,
                });
                serverTotal = page.total;
                if (page.entries.length === 0) break;
                collected.push(...page.entries);
                fetchOffset += page.entries.length;
                if (fetchOffset >= serverTotal || collected.length >= MAX_LOADED_ENTRIES) break;
            }
            setAllEntries(collected);
            setTotal(serverTotal);
            setTruncated(collected.length < serverTotal);
        } catch (e) {
            setError(e instanceof Error ? e.message : "加载文献库失败");
        } finally {
            setLoading(false);
        }
    }, [projectId]);

    useEffect(() => {
        // eslint-disable-next-line react-hooks/set-state-in-effect -- 项目切换回到第一页
        setOffset(0);
        void load();
    }, [load]);

    // 项目切换时清空检索/表单/子 Tab 状态，避免跨项目串数据。
    useEffect(() => {
        /* eslint-disable react-hooks/set-state-in-effect -- 项目切换清空检索/表单/筛选状态 */
        setSection("project");
        setLibraryQuery("");
        setVerifiedFilter("all");
        setReadingFilter("all");
        setScreeningFilter("all");
        setSortBy("recent");
        setHits([]);
        setSearched(false);
        setKeyword("");
        setSearchNote(null);
        setSources(DEFAULT_SEARCH_SOURCES);
        setManualOpen(false);
        setNotice(null);
        setNoticeTone("success");
        setSearchError(null);
        setError(null);
        setDecisionEntry(null);
        setDecisionDialogOpen(false);
        setDecisions([]);
        setDecisionsUnavailable(false);
        setQualityAppraisals([]);
        setQualityUnavailable(false);
        setQualityEntry(null);
        setQualityDialogOpen(false);
        setCitationEntry(null);
        setCitationOpen(false);
        setAiStrategyOpen(false);
        setAiSummaryEntry(null);
        setAiSummaryOpen(false);
        setAiScreeningOpen(false);
        setAiBatchOpen(false);
        setSavedSummaryEntry(null);
        /* eslint-enable react-hooks/set-state-in-effect */
    }, [projectId]);

    // 过滤条件变化时回到第一页。
    useEffect(() => {
        // eslint-disable-next-line react-hooks/set-state-in-effect -- 筛选/排序变化回到第一页
        setOffset(0);
    }, [libraryQuery, verifiedFilter, readingFilter, screeningFilter, sortBy]);

    // 系统综述判定（筛选端点未启用时静默降级，不阻塞文献库）。
    const loadDecisions = useCallback(async () => {
        try {
            setDecisions(await academicApi.listScreeningDecisions(projectId));
            setDecisionsUnavailable(false);
        } catch (e) {
            if (isEndpointUnavailable(e)) setDecisionsUnavailable(true);
        }
    }, [projectId]);

    useEffect(() => {
        // eslint-disable-next-line react-hooks/set-state-in-effect -- 项目切换时刷新 PRISMA 计数
        setScreeningRefreshToken((token) => token + 1);
        void loadDecisions();
    }, [loadDecisions]);

    // 质量评价（端点未启用时静默降级，不阻塞文献库）。
    const loadQuality = useCallback(async () => {
        try {
            setQualityAppraisals(await academicApi.listQuality(projectId));
            setQualityUnavailable(false);
        } catch (e) {
            if (isEndpointUnavailable(e)) setQualityUnavailable(true);
        }
    }, [projectId]);

    useEffect(() => {
        // eslint-disable-next-line react-hooks/set-state-in-effect -- 项目切换时异步加载质量评价（结果落状态）
        void loadQuality();
    }, [loadQuality]);

    /** 同一 reviewer 对同一文献只保留最新评价（后端 upsert 语义）。 */
    function mergeQuality(next: AcademicQualityAppraisal) {
        setQualityAppraisals((current) => {
            const reviewer = next.reviewerUid ?? "";
            const index = current.findIndex(
                (item) =>
                    item.literatureId === next.literatureId &&
                    (item.reviewerUid ?? "") === reviewer,
            );
            if (index < 0) return [next, ...current];
            const copy = [...current];
            copy[index] = next;
            return copy;
        });
    }

    function openQualityDialog(entry: AcademicLiteratureEntry) {
        setQualityEntry(entry);
        setQualityDialogOpen(true);
    }

    function openCitationGraph(entry: AcademicLiteratureEntry) {
        setCitationEntry(entry);
        setCitationOpen(true);
    }

    /**
     * 行主操作「总结」：打开 AI 总结弹窗（打开即自动生成并保存；有全文优先全文）。
     * 已保存的总结仍可在行内预览点击查看。
     */
    function openAiSummary(entry: AcademicLiteratureEntry) {
        setAiSummaryEntry(entry);
        setAiSummaryOpen(true);
    }

    /** 行主操作「阅读」：打开阅读弹窗（按 id 拉取单篇详情，含全文正文）。 */
    function openReader(entry: AcademicLiteratureEntry) {
        setReaderEntry(entry);
        setReaderOpen(true);
    }

    /** 打开已保存的完整 AI 总结（行内摘要预览点击）。 */
    function openSavedSummary(entry: AcademicLiteratureEntry) {
        setSavedSummaryEntry(entry);
    }

    /** 关闭行内「更多」菜单（原生 details，无受控状态）。 */
    function closeRowMenu(event: ReactMouseEvent<HTMLElement>) {
        event.currentTarget.closest("details")?.removeAttribute("open");
    }

    // Close the row menus only on an outside click / another menu opening — never
    // on hover or scroll (the old onMouseLeave handler closed the menu as soon as
    // the list moved under the cursor).
    useEffect(() => {
        function onPointerDown(event: PointerEvent) {
            const target = event.target as Node | null;
            if (!target) return;
            document.querySelectorAll<HTMLDetailsElement>("details[data-row-menu]").forEach((menu) => {
                if (menu.open && !menu.contains(target)) menu.removeAttribute("open");
            });
        }
        document.addEventListener("pointerdown", onPointerDown);
        return () => document.removeEventListener("pointerdown", onPointerDown);
    }, []);

    /**
     * 「补全摘要」（plan/1.0.28）：调用 enrich 端点按 DOI/题录信息从外部来源
     * （Crossref / OpenAlex / Europe PMC / Semantic Scholar）抓取摘要并写回文献。
     * enriched=false 表示未补全（无 DOI / 来源未命中等），按后端 reason 提示
     * 「未找到摘要」，绝不显示成成功。
     */
    async function enrichEntry(entry: AcademicLiteratureEntry) {
        setBusy(`enrich-${entry.id}`);
        setNotice(null);
        setError(null);
        try {
            const result = await academicApi.enrichLiterature(
                projectId,
                entry.id || entry.citeKey,
            );
            if (!result.enriched) {
                const reason = result.reason?.trim() ?? "";
                if (reason.includes("已有摘要")) {
                    // 后端已有摘要（本地列表未及时刷新）：刷新列表即可，不提示「未找到」。
                    flash(`《${entry.title}》已有摘要，无需补全。`, "warning");
                    await refreshAfterWrite();
                    return;
                }
                flash(
                    `未找到摘要：《${entry.title}》${reason ? `（${reason}）` : "（无 DOI 或外部来源未收录）"}`,
                    "warning",
                );
                return;
            }
            const source = abstractSourceLabel(result.source);
            flash(`已补全摘要：《${entry.title}》${source ? `（来源：${source}）` : ""}`);
            await refreshAfterWrite();
        } catch (e) {
            const reason = aiUnavailableMessage(e);
            if (reason) setError(reason);
            else setError(aiFailureMessage(e, "补全摘要失败"));
        } finally {
            setBusy(null);
        }
    }

    /**
     * 「抓取全文」（plan/1.0.29）：按 DOI 从开放获取来源（Unpaywall / OpenAlex /
     * Semantic Scholar / Europe PMC / arXiv）抓取 PDF/XML 并解析为文本写回文献。
     * enriched=false 表示未抓到（无 DOI / 无开放获取全文 / 解析失败），按后端 reason
     * 以黄色提示展示，绝不显示成成功。
     */
    async function fetchFullText(entry: AcademicLiteratureEntry) {
        setBusy(`fulltext-${entry.id}`);
        setNotice(null);
        setError(null);
        try {
            const result = await academicApi.fetchLiteratureFullText(
                projectId,
                entry.id || entry.citeKey,
            );
            if (!result.enriched) {
                const reason = result.reason?.trim() ?? "";
                if (reason.includes("已有全文")) {
                    // 后端已有全文（本地列表未及时刷新）：刷新列表即可，不提示「未找到」。
                    flash(`《${entry.title}》已有开放获取全文，无需再次抓取。`, "warning");
                    await refreshAfterWrite();
                    return;
                }
                flash(
                    `未抓取到全文：《${entry.title}》${reason ? `（${reason}）` : "（无 DOI / 无开放获取来源 / 解析失败）"}`,
                    "warning",
                );
                return;
            }
            flash(`${fullTextFetchedHint(result.chars, result.source)}：《${entry.title}》`);
            await refreshAfterWrite();
        } catch (e) {
            if (isEndpointUnavailable(e)) {
                setError("抓取全文接口未启用：后端可能尚未部署最新 app-ts，请稍后重试。");
            } else {
                setError(aiFailureMessage(e, "抓取全文失败"));
            }
        } finally {
            setBusy(null);
        }
    }

    /**
     * 使用 AI 生成的检索式：只填入检索框并按建议选中检索源，是否执行仍由用户点「检索」。
     * 后端可能返回六源之外的源名，未知源忽略（保持当前选择）。
     */
    function applyGeneratedSearch(query: string, nextSources: string[]) {
        setKeyword(query);
        const allowed = nextSources.filter((item): item is AcademicSearchSource =>
            SEARCH_SOURCE_OPTIONS.some((option) => option.value === item),
        );
        if (allowed.length > 0) setSources(allowed);
        setSection("online");
        flash(
            allowed.length > 0
                ? "已填入 AI 检索式并选中建议检索源，点击「检索」即可执行。"
                : "已填入 AI 检索式，点击「检索」即可执行（检索源保持不变）。",
        );
    }

    function flash(message: string, tone: "success" | "warning" = "success") {
        setNotice(message);
        setNoticeTone(tone);
    }

    async function refreshAfterWrite() {
        await load();
        await onChanged();
    }

    function toggleSource(value: AcademicSearchSource) {
        setSources((current) => {
            if (current.includes(value)) {
                // 至少保留一个源；清空时恢复后端默认。
                return current.length > 1 ? current.filter((item) => item !== value) : current;
            }
            return [...current, value];
        });
    }

    async function search() {
        const q = keyword.trim();
        if (!q) return;
        setSearching(true);
        setSearchError(null);
        setSearchNote(null);
        setNotice(null);
        try {
            const result = await academicApi.searchLiteratureSources({
                q,
                sources,
                limit: 10,
                projectId,
            });
            setHits(result.hits);
            setSearched(true);
        } catch (e) {
            if (isEndpointUnavailable(e)) {
                // 多源端点未部署时回退旧版单源检索，绝不假装多源成功。
                try {
                    const fallback = await academicApi.searchLiterature(q, { limit: 10, source: "auto" });
                    setHits(fallback.hits);
                    setSearched(true);
                    setSearchNote("多源检索后端未启用，已回退旧版单源检索（Crossref 优先）。");
                } catch (fallbackError) {
                    setSearchError(
                        fallbackError instanceof Error ? fallbackError.message : "检索失败",
                    );
                }
            } else {
                setSearchError(e instanceof Error ? e.message : "检索失败");
            }
        } finally {
            setSearching(false);
        }
    }

    async function openDecisionDialog(entry: AcademicLiteratureEntry) {
        setDecisionEntry(entry);
        setDecisionDialogOpen(true);
        await loadDecisions();
    }

    const decisionsByLiterature = useMemo(() => {
        const map = new Map<string, AcademicScreeningDecision[]>();
        for (const decision of decisions) {
            const list = map.get(decision.literatureId) ?? [];
            list.push(decision);
            map.set(decision.literatureId, list);
        }
        return map;
    }, [decisions]);

    /** 最新标题摘要阶段判定（用于徽标 / 过滤 / 摘要计数）。 */
    const latestDecisionByLiterature = useMemo(() => {
        const map = new Map<string, AcademicScreeningDecision>();
        for (const decision of decisions) {
            if (decision.stage !== "title_abstract") continue;
            const current = map.get(decision.literatureId);
            if (!current || (decision.createdAt ?? 0) >= (current.createdAt ?? 0)) {
                map.set(decision.literatureId, decision);
            }
        }
        return map;
    }, [decisions]);

    const qualityByLiterature = useMemo(() => {
        const map = new Map<string, AcademicQualityAppraisal[]>();
        for (const appraisal of qualityAppraisals) {
            const list = map.get(appraisal.literatureId) ?? [];
            list.push(appraisal);
            map.set(appraisal.literatureId, list);
        }
        return map;
    }, [qualityAppraisals]);

    const latestQualityByLiterature = useMemo(() => {
        const map = new Map<string, AcademicQualityAppraisal>();
        for (const appraisal of qualityAppraisals) {
            const current = map.get(appraisal.literatureId);
            if (!current || (appraisal.updatedAt ?? 0) > (current.updatedAt ?? 0)) {
                map.set(appraisal.literatureId, appraisal);
            }
        }
        return map;
    }, [qualityAppraisals]);

    // ---- 本地筛选 / 排序 / 分页 / 摘要 ----
    const filteredEntries = useMemo(() => {
        const query = libraryQuery.trim().toLowerCase();
        const filtered = allEntries.filter((entry) => {
            if (query) {
                const haystack = [
                    entry.title,
                    entry.citeKey,
                    entry.venue ?? "",
                    entry.doi ?? "",
                    ...(entry.authors ?? []),
                    ...(entry.keywords ?? []),
                ]
                    .join(" ")
                    .toLowerCase();
                if (!haystack.includes(query)) return false;
            }
            if (verifiedFilter === "verified" && !entry.verified) return false;
            if (verifiedFilter === "unverified" && entry.verified) return false;
            if (readingFilter !== "all" && readingStatusOf(entry) !== readingFilter) return false;
            if (screeningFilter !== "all") {
                const decision = latestDecisionByLiterature.get(entry.id);
                if (screeningFilter === "none") {
                    if (decision) return false;
                } else if (decision?.decision !== screeningFilter) {
                    return false;
                }
            }
            return true;
        });
        if (sortBy === "year") {
            return filtered.sort(
                (a, b) => (b.year ?? 0) - (a.year ?? 0) || b.importedAt - a.importedAt,
            );
        }
        return filtered.sort((a, b) => b.importedAt - a.importedAt);
    }, [
        allEntries,
        libraryQuery,
        verifiedFilter,
        readingFilter,
        screeningFilter,
        sortBy,
        latestDecisionByLiterature,
    ]);

    const filteredTotal = filteredEntries.length;
    const entries = useMemo(
        () => filteredEntries.slice(offset, offset + PAGE_SIZE),
        [filteredEntries, offset],
    );

    // 删除/筛选后当前页可能越界：回退到最后一个有效页。
    useEffect(() => {
        if (offset > 0 && offset >= filteredTotal) {
            // eslint-disable-next-line react-hooks/set-state-in-effect -- 过滤后页数变少时回退页码
            setOffset(Math.max(0, Math.floor(Math.max(filteredTotal - 1, 0) / PAGE_SIZE) * PAGE_SIZE));
        }
    }, [filteredTotal, offset]);

    const verifiedCount = useMemo(
        () => allEntries.filter((entry) => entry.verified).length,
        [allEntries],
    );
    const unreadCount = useMemo(
        () => allEntries.filter((entry) => readingStatusOf(entry) === "unread").length,
        [allEntries],
    );
    /** 尚未生成 AI 总结的文献数（批量总结按钮提示用；plan/1.0.28）。 */
    const unsummarizedCount = useMemo(
        () => allEntries.filter((entry) => (entry.aiSummary ?? "").trim() === "").length,
        [allEntries],
    );
    const screeningStats = useMemo(() => {
        const stats: Record<AcademicScreeningDecisionValue | "undecided", number> = {
            include: 0,
            maybe: 0,
            exclude: 0,
            undecided: 0,
        };
        for (const entry of allEntries) {
            const decision = latestDecisionByLiterature.get(entry.id);
            if (!decision) stats.undecided += 1;
            else stats[decision.decision] += 1;
        }
        return stats;
    }, [allEntries, latestDecisionByLiterature]);

    const filtersActive =
        libraryQuery.trim() !== "" ||
        verifiedFilter !== "all" ||
        readingFilter !== "all" ||
        screeningFilter !== "all";

    function clearFilters() {
        setLibraryQuery("");
        setVerifiedFilter("all");
        setReadingFilter("all");
        setScreeningFilter("all");
        setSortBy("recent");
    }

    async function addHit(hit: AcademicLiteratureHit) {
        const key = hit.title;
        setBusy(`hit-${key}`);
        setNotice(null);
        setError(null);
        try {
            const result = await academicApi.addLiterature(projectId, {
                title: hit.title,
                authors: hit.authors.length > 0 ? hit.authors : undefined,
                year: hit.year,
                venue: hit.venue,
                doi: hit.doi,
                url: hit.url,
                abstract: hit.abstract,
            });
            flash(
                result.duplicate
                    ? `库中已有该文献：[${result.entry.citeKey}]《${result.entry.title}》，未重复加入。`
                    : `已加入文献库：[${result.entry.citeKey}]《${result.entry.title}》（未核验）。`,
            );
            await refreshAfterWrite();
        } catch (e) {
            setError(e instanceof Error ? e.message : "加入失败");
        } finally {
            setBusy(null);
        }
    }

    async function submitManual() {
        if (!manualTitle.trim()) return;
        setBusy("manual");
        setNotice(null);
        setError(null);
        try {
            const year = manualYear.trim() ? Number.parseInt(manualYear.trim(), 10) : undefined;
            const result = await academicApi.addLiterature(projectId, {
                title: manualTitle.trim(),
                authors: manualAuthors
                    .split(/[,，、;；\n]+/)
                    .map((item) => item.trim())
                    .filter(Boolean),
                year: Number.isFinite(year) ? year : undefined,
                venue: manualVenue.trim() || undefined,
                doi: manualDoi.trim() || undefined,
                url: manualUrl.trim() || undefined,
            });
            flash(
                result.duplicate
                    ? `库中已有该文献：[${result.entry.citeKey}]《${result.entry.title}》。`
                    : `已加入文献库：[${result.entry.citeKey}]《${result.entry.title}》（未核验）。`,
            );
            setManualTitle("");
            setManualAuthors("");
            setManualYear("");
            setManualVenue("");
            setManualDoi("");
            setManualUrl("");
            setManualOpen(false);
            await refreshAfterWrite();
        } catch (e) {
            setError(e instanceof Error ? e.message : "添加失败");
        } finally {
            setBusy(null);
        }
    }

    async function verify(entry: AcademicLiteratureEntry) {
        setBusy(`verify-${entry.id}`);
        setNotice(null);
        setError(null);
        try {
            const result = await academicApi.verifyLiterature(projectId, entry.citeKey);
            flash(result.message || (result.verified ? "已核验。" : "未核验。"));
            await refreshAfterWrite();
        } catch (e) {
            setError(e instanceof Error ? e.message : "核验失败");
        } finally {
            setBusy(null);
        }
    }

    async function remove(entry: AcademicLiteratureEntry) {
        setBusy(`delete-${entry.id}`);
        setNotice(null);
        setError(null);
        try {
            await academicApi.deleteLiterature(projectId, entry.citeKey);
            flash(`已移除 [${entry.citeKey}]《${entry.title}》。`);
            await refreshAfterWrite();
        } catch (e) {
            setError(e instanceof Error ? e.message : "删除失败");
        } finally {
            setPendingDelete(null);
            setBusy(null);
        }
    }

    async function exportBibtex() {
        setBusy("export");
        setError(null);
        try {
            const result = await academicApi.exportBibtex(projectId);
            setExportText(result.bibtex);
        } catch (e) {
            setError(e instanceof Error ? e.message : "导出失败");
        } finally {
            setBusy(null);
        }
    }

    async function copy(value: string, hint: string) {
        const ok = await copyText(value);
        setCopyHint(ok ? hint : "复制失败，请手动选中文本复制");
        window.setTimeout(() => setCopyHint(null), 2500);
    }

    const pageIndex = Math.floor(offset / PAGE_SIZE) + 1;
    const pageCount = Math.max(1, Math.ceil(filteredTotal / PAGE_SIZE));

    return (
        <div className="space-y-3">
            {error && <ErrorBanner message={error} onRetry={() => void load()} />}
            {notice && (
                <div
                    className={`flex items-start gap-2 rounded-lg border-l-2 px-3 py-2.5 text-[12px] ${
                        noticeTone === "warning"
                            ? "border-warning bg-warning/10 text-warning"
                            : "border-success bg-success/5 text-success"
                    }`}
                >
                    {noticeTone === "warning" ? (
                        <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    ) : (
                        <Check className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    )}
                    <span className="min-w-0 flex-1 break-words">{notice}</span>
                </div>
            )}
            {truncated && (
                <p className="rounded-lg bg-warning/10 px-3 py-2 text-[11px] text-warning">
                    项目文献共 {total} 篇，本地筛选/统计仅覆盖前 {MAX_LOADED_ENTRIES} 篇；导出 BibTeX 与在线检索仍覆盖全部。
                </p>
            )}

            {/* 顶部紧凑摘要栏 */}
            <section className="rounded-xl border border-border-subtle bg-surface px-3.5 py-2.5">
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-[11px] text-secondary">
                    <span>
                        项目文献{" "}
                        <span className="text-[13px] font-semibold text-foreground">{total}</span> 篇
                    </span>
                    <span className="hidden h-3 w-px bg-border sm:block" />
                    <span>
                        已核验{" "}
                        <span className="text-[13px] font-semibold text-success">{verifiedCount}</span>
                    </span>
                    <span>
                        待读{" "}
                        <span className="text-[13px] font-semibold text-warning">{unreadCount}</span>
                    </span>
                    <span className="hidden h-3 w-px bg-border sm:block" />
                    {decisionsUnavailable ? (
                        <span className="text-tertiary">筛选：后端未启用</span>
                    ) : (
                        <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
                            <span>
                                纳入 <span className="font-semibold text-success">{screeningStats.include}</span>
                            </span>
                            <span>
                                待定 <span className="font-semibold text-warning">{screeningStats.maybe}</span>
                            </span>
                            <span>
                                排除 <span className="font-semibold text-danger">{screeningStats.exclude}</span>
                            </span>
                            <span className="text-tertiary">
                                未筛 <span className="font-semibold text-secondary">{screeningStats.undecided}</span>
                            </span>
                        </span>
                    )}
                    <span className="ml-auto flex items-center gap-1.5">
                        <button
                            type="button"
                            onClick={() => void load()}
                            disabled={loading}
                            className="rounded-full border border-border px-2.5 py-1 text-[11px] font-medium text-secondary transition-colors hover:bg-border-subtle hover:text-foreground disabled:opacity-40"
                        >
                            刷新
                        </button>
                        <button
                            type="button"
                            onClick={() => void exportBibtex()}
                            disabled={busy !== null || total === 0}
                            className="inline-flex items-center gap-1 rounded-full border border-border px-2.5 py-1 text-[11px] font-medium text-foreground transition-colors hover:bg-border-subtle disabled:opacity-40"
                        >
                            {busy === "export" ? (
                                <Loader2 className="h-3 w-3 animate-spin" />
                            ) : (
                                <Download className="h-3 w-3" />
                            )}
                            导出 BibTeX
                        </button>
                    </span>
                </div>
            </section>

            {/* 内部子 Tab（segmented） */}
            <div className="flex flex-wrap gap-1 rounded-xl border border-border-subtle bg-surface p-1" role="tablist">
                {SECTION_TABS.map((item) => {
                    const Icon = item.icon;
                    const active = section === item.id;
                    return (
                        <button
                            key={item.id}
                            type="button"
                            role="tab"
                            aria-selected={active}
                            onClick={() => setSection(item.id)}
                            className={
                                active
                                    ? "inline-flex flex-1 items-center justify-center gap-1 rounded-lg bg-foreground px-3 py-1.5 text-[12px] font-medium text-surface sm:flex-none"
                                    : "inline-flex flex-1 items-center justify-center gap-1 rounded-lg px-3 py-1.5 text-[12px] font-medium text-secondary transition-colors hover:bg-border-subtle hover:text-foreground sm:flex-none"
                            }
                        >
                            <Icon className="h-3.5 w-3.5 shrink-0" />
                            {item.label}
                        </button>
                    );
                })}
            </div>

            {section === "project" ? (
                <section className="rounded-xl border border-border-subtle bg-surface">
                    {/* 工具栏：关键词 + 过滤 + 排序 */}
                    <div className="space-y-2 border-b border-border-subtle px-3 py-2.5 sm:px-4">
                        <div className="flex flex-col gap-2 lg:flex-row lg:items-center">
                            <div className="relative min-w-0 flex-1">
                                <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-tertiary" />
                                <input
                                    value={libraryQuery}
                                    onChange={(e) => setLibraryQuery(e.target.value)}
                                    placeholder="搜索标题 / 作者 / citeKey / DOI / 关键词"
                                    className="field h-9 w-full py-0 pl-8 text-[12px] lg:max-w-[520px]"
                                />
                            </div>
                            <div className="grid grid-cols-2 gap-1.5 sm:flex sm:flex-wrap sm:items-center">
                                <select
                                    value={verifiedFilter}
                                    onChange={(e) => setVerifiedFilter(e.target.value as VerifiedFilter)}
                                    aria-label="核验状态过滤"
                                    className="field h-8 w-full min-w-0 py-0 text-[11px] sm:w-[136px]"
                                >
                                    <option value="all">核验：全部</option>
                                    <option value="verified">已核验</option>
                                    <option value="unverified">未核验</option>
                                </select>
                                <select
                                    value={readingFilter}
                                    onChange={(e) => setReadingFilter(e.target.value as ReadingFilter)}
                                    aria-label="阅读状态过滤"
                                    className="field h-8 w-full min-w-0 py-0 text-[11px] sm:w-[136px]"
                                >
                                    <option value="all">阅读：全部</option>
                                    <option value="unread">未读</option>
                                    <option value="reading">在读</option>
                                    <option value="read">已读</option>
                                </select>
                                <select
                                    value={screeningFilter}
                                    onChange={(e) => setScreeningFilter(e.target.value as ScreeningFilter)}
                                    disabled={decisionsUnavailable}
                                    aria-label="筛选状态过滤"
                                    className="field h-8 w-full min-w-0 py-0 text-[11px] sm:w-[136px] disabled:opacity-40"
                                >
                                    <option value="all">筛选：全部</option>
                                    <option value="include">纳入</option>
                                    <option value="maybe">待定</option>
                                    <option value="exclude">排除</option>
                                    <option value="none">未筛选</option>
                                </select>
                                <select
                                    value={sortBy}
                                    onChange={(e) => setSortBy(e.target.value as SortBy)}
                                    aria-label="排序"
                                    className="field h-8 w-full min-w-0 py-0 text-[11px] sm:w-[136px]"
                                >
                                    <option value="recent">排序：最近加入</option>
                                    <option value="year">排序：年份</option>
                                </select>
                                {filtersActive && (
                                    <button
                                        type="button"
                                        onClick={clearFilters}
                                        className="col-span-2 inline-flex h-8 shrink-0 items-center justify-center gap-1 rounded-full border border-border px-2.5 text-[11px] font-medium text-secondary transition-colors hover:bg-border-subtle hover:text-foreground sm:col-span-1"
                                    >
                                        清除筛选
                                    </button>
                                )}
                            </div>
                        </div>
                        <div className="flex flex-wrap items-center justify-between gap-1.5">
                            <p className="text-[11px] text-tertiary">
                                {filtersActive
                                    ? `筛选后 ${filteredTotal} / 共 ${total} 篇`
                                    : `共 ${total} 篇`}
                                {" · 每页 "}
                                {PAGE_SIZE}
                                {" 篇"}
                            </p>
                            <button
                                type="button"
                                onClick={() => setAiBatchOpen(true)}
                                disabled={loading || total === 0}
                                className="inline-flex shrink-0 items-center gap-1 rounded-full border border-accent/40 bg-accent-soft px-2.5 py-1 text-[11px] font-medium text-accent transition-opacity hover:opacity-90 disabled:opacity-40"
                                title="为项目中尚未总结的文献分批生成 AI 总结并保存到文献库"
                            >
                                <Sparkles className="h-3 w-3" />
                                AI 总结未总结文献
                                {unsummarizedCount > 0 && (
                                    <span className="rounded bg-accent/15 px-1 text-[10px]">
                                        {unsummarizedCount}
                                    </span>
                                )}
                            </button>
                        </div>
                    </div>

                    {loading ? (
                        <LoadingBlock label="加载文献库…" />
                    ) : total === 0 ? (
                        <div className="px-4 py-10 text-center">
                            <p className="text-[12px] text-secondary">
                                文献库还没有文献。先去「在线检索」按关键词/六源检索候选入库，或在对话中让学术 agent 导入 BibTeX/CSL。
                            </p>
                            <button
                                type="button"
                                onClick={() => setSection("online")}
                                className="mt-3 inline-flex items-center gap-1 rounded-full border border-border px-3 py-1.5 text-[12px] font-medium text-foreground transition-colors hover:bg-border-subtle"
                            >
                                <Search className="h-3.5 w-3.5" />
                                去在线检索
                            </button>
                        </div>
                    ) : filteredTotal === 0 ? (
                        <div className="px-4 py-10 text-center">
                            <p className="text-[12px] text-secondary">没有匹配当前筛选条件的文献。</p>
                            <button
                                type="button"
                                onClick={clearFilters}
                                className="mt-3 inline-flex items-center gap-1 rounded-full border border-border px-3 py-1.5 text-[12px] font-medium text-foreground transition-colors hover:bg-border-subtle"
                            >
                                清除筛选
                            </button>
                        </div>
                    ) : (
                        <ul className="space-y-2 p-3 sm:p-4">
                            {entries.map((entry, index) => {
                                const titleDecision = latestDecisionByLiterature.get(entry.id);
                                const entryQuality = qualityByLiterature.get(entry.id) ?? [];
                                const latestQuality = latestQualityByLiterature.get(entry.id);
                                const reading = readingStatusOf(entry);
                                // 「更多」菜单里的补充入口（plan/1.0.28/1.0.29）：补全摘要 / 抓取全文
                                const canEnrich =
                                    (entry.abstract ?? "").trim() === "" &&
                                    !hasMeaningfulAiSummaryText(entry.aiSummary);
                                const canFetchFullText = !hasLiteratureFullText(entry);
                                return (
                                    <li
                                        key={entry.id}
                                        className="rounded-lg border border-border-subtle px-3 py-2.5"
                                    >
                                        <div className="flex flex-col gap-2 lg:flex-row lg:items-start">
                                            <div className="min-w-0 flex-1">
                                                <div className="flex flex-wrap items-center gap-1.5">
                                                    <span className="text-[11px] text-tertiary">
                                                        {offset + index + 1}.
                                                    </span>
                                                    <span className="rounded bg-border-subtle px-1.5 py-0.5 font-mono text-[10px] text-secondary">
                                                        {entry.citeKey}
                                                    </span>
                                                    <span className="text-[13px] font-medium break-words text-foreground">
                                                        《{entry.title}》
                                                    </span>
                                                </div>
                                                <div className="mt-0.5 text-[11px] break-words text-secondary">
                                                    {authorsLine(entry.authors)}
                                                    {entry.year ? `｜${entry.year}` : ""}
                                                    {entry.venue ? `｜${entry.venue}` : ""}
                                                    {entry.doi ? `｜DOI: ${entry.doi}` : ""}
                                                </div>

                                                {/* 状态徽标：核验 / 阅读 / 筛选 / 质量 */}
                                                <div className="mt-1 flex flex-wrap items-center gap-1">
                                                    {entry.verified ? (
                                                        <Pill className="bg-success/10 text-success">
                                                            <ShieldCheck className="h-2.5 w-2.5" />
                                                            已核验
                                                        </Pill>
                                                    ) : (
                                                        <Pill className="bg-warning/10 text-warning">未核验</Pill>
                                                    )}
                                                    <Pill
                                                        className={
                                                            reading === "read"
                                                                ? "bg-success/10 text-success"
                                                                : reading === "reading"
                                                                  ? "bg-accent-soft text-accent"
                                                                  : "bg-border-subtle text-secondary"
                                                        }
                                                    >
                                                        {READING_LABELS[reading]}
                                                    </Pill>
                                                    {decisionsUnavailable ? null : titleDecision ? (
                                                        <DecisionPill decision={titleDecision.decision} />
                                                    ) : (
                                                        <Pill className="bg-border-subtle text-tertiary">未筛</Pill>
                                                    )}
                                                    {latestQuality && (
                                                        <Pill className="bg-accent-soft text-accent">
                                                            <Gauge className="h-2.5 w-2.5" />
                                                            质量{" "}
                                                            {typeof latestQuality.overall === "number"
                                                                ? latestQuality.overall
                                                                : "已评"}
                                                        </Pill>
                                                    )}
                                                </div>
                                                {/* 已保存的 AI 总结：一行预览，点击打开完整摘要 */}
                                                {hasMeaningfulAiSummaryText(entry.aiSummary) && (
                                                    <button
                                                        type="button"
                                                        onClick={() => openSavedSummary(entry)}
                                                        className="mt-1 flex w-full items-center gap-1 rounded-lg bg-border-subtle/40 px-2 py-1 text-left transition-colors hover:bg-border-subtle"
                                                        title="查看完整 AI 总结（已保存到文献）"
                                                    >
                                                        <Sparkles className="h-3 w-3 shrink-0 text-accent" />
                                                        <span className="min-w-0 flex-1 truncate text-[11px] leading-relaxed text-secondary">
                                                            AI 总结：{entry.aiSummary}
                                                        </span>
                                                    </button>
                                                )}
                                            </div>

                                            {/* 主操作只有「阅读」「总结」；核验 / 引用图 / 质量 / 筛选 / 补全摘要 / 抓取全文 / 删除收进「更多」菜单（plan/1.0.29） */}
                                            <div className="flex shrink-0 flex-wrap items-center gap-1">
                                                <button
                                                    type="button"
                                                    onClick={() => openReader(entry)}
                                                    className="inline-flex items-center gap-1 rounded-full border border-border px-2 py-1 text-[11px] font-medium text-foreground transition-colors hover:bg-border-subtle"
                                                    title="阅读：查看题录 / 摘要 / 全文（无全文时可抓取）"
                                                >
                                                    <BookOpen className="h-3 w-3" />
                                                    阅读
                                                </button>
                                                <button
                                                    type="button"
                                                    onClick={() => openAiSummary(entry)}
                                                    className="inline-flex items-center gap-1 rounded-full border border-accent/40 bg-accent-soft px-2 py-1 text-[11px] font-medium text-accent transition-opacity hover:opacity-90"
                                                    title="AI 总结：打开弹窗并自动生成（有全文时优先基于全文）；已保存的总结可在行内预览"
                                                >
                                                    <Sparkles className="h-3 w-3" />
                                                    总结
                                                </button>
                                                <details
                                                    className="relative"
                                                    name="literature-more"
                                                    data-row-menu="true"
                                                >
                                                    <summary
                                                        className="inline-flex cursor-pointer list-none items-center gap-1 rounded-full border border-border px-2 py-1 text-[11px] font-medium text-secondary transition-colors hover:bg-border-subtle hover:text-foreground [&::-webkit-details-marker]:hidden"
                                                        title="更多操作：核验 / 引用图 / 质量 / 筛选 / 补全摘要 / 抓取全文 / 删除"
                                                    >
                                                        更多
                                                        <ChevronDown className="h-3 w-3" />
                                                    </summary>
                                                    <div className="absolute right-0 z-20 mt-1 w-48 rounded-lg border border-border bg-surface p-1 shadow-lg">
                                                        <button
                                                            type="button"
                                                            onClick={(event) => {
                                                                closeRowMenu(event);
                                                                void verify(entry);
                                                            }}
                                                            disabled={busy !== null}
                                                            className="flex w-full items-center gap-1.5 rounded-md px-2 py-1.5 text-left text-[11px] font-medium text-foreground transition-colors hover:bg-border-subtle disabled:opacity-40"
                                                            title="Crossref DOI 核验"
                                                        >
                                                            {busy === `verify-${entry.id}` ? (
                                                                <Loader2 className="h-3 w-3 animate-spin" />
                                                            ) : (
                                                                <ShieldCheck className="h-3 w-3" />
                                                            )}
                                                            核验
                                                        </button>
                                                        {entry.doi && (
                                                            <button
                                                                type="button"
                                                                onClick={(event) => {
                                                                    closeRowMenu(event);
                                                                    openCitationGraph(entry);
                                                                }}
                                                                className="flex w-full items-center gap-1.5 rounded-md px-2 py-1.5 text-left text-[11px] font-medium text-foreground transition-colors hover:bg-border-subtle disabled:opacity-40"
                                                                title="打开 OpenAlex 引用图（被引 / 参考文献 / 相关工作）"
                                                            >
                                                                <Network className="h-3 w-3" />
                                                                引用图
                                                            </button>
                                                        )}
                                                        {qualityUnavailable ? null : (
                                                            <button
                                                                type="button"
                                                                onClick={(event) => {
                                                                    closeRowMenu(event);
                                                                    openQualityDialog(entry);
                                                                }}
                                                                className="flex w-full items-center gap-1.5 rounded-md px-2 py-1.5 text-left text-[11px] font-medium text-foreground transition-colors hover:bg-border-subtle disabled:opacity-40"
                                                                title="质量评价：自定义维度 0-5 分 + 总评 + 备注"
                                                            >
                                                                <Gauge className="h-3 w-3" />
                                                                质量
                                                                {entryQuality.length > 0 && (
                                                                    <span className="rounded bg-border-subtle px-1 text-[10px] text-secondary">
                                                                        {entryQuality.length}
                                                                    </span>
                                                                )}
                                                            </button>
                                                        )}
                                                        {decisionsUnavailable ? null : (
                                                            <button
                                                                type="button"
                                                                onClick={(event) => {
                                                                    closeRowMenu(event);
                                                                    void openDecisionDialog(entry);
                                                                }}
                                                                disabled={busy !== null}
                                                                className="flex w-full items-center gap-1.5 rounded-md px-2 py-1.5 text-left text-[11px] font-medium text-foreground transition-colors hover:bg-border-subtle disabled:opacity-40"
                                                                title="筛选：选择阶段（标题摘要/全文）并填写排除原因"
                                                            >
                                                                <Filter className="h-3 w-3" />
                                                                筛选
                                                            </button>
                                                        )}
                                                        {canEnrich && (
                                                            <button
                                                                type="button"
                                                                onClick={(event) => {
                                                                    closeRowMenu(event);
                                                                    void enrichEntry(entry);
                                                                }}
                                                                disabled={busy !== null}
                                                                className="flex w-full items-center gap-1.5 rounded-md px-2 py-1.5 text-left text-[11px] font-medium text-foreground transition-colors hover:bg-border-subtle disabled:opacity-40"
                                                                title="从 Crossref / OpenAlex / Europe PMC / Semantic Scholar 抓取摘要并写回文献（需要 DOI）"
                                                            >
                                                                {busy === `enrich-${entry.id}` ? (
                                                                    <Loader2 className="h-3 w-3 animate-spin" />
                                                                ) : (
                                                                    <FileText className="h-3 w-3" />
                                                                )}
                                                                补全摘要
                                                            </button>
                                                        )}
                                                        {canFetchFullText && (
                                                            <button
                                                                type="button"
                                                                onClick={(event) => {
                                                                    closeRowMenu(event);
                                                                    void fetchFullText(entry);
                                                                }}
                                                                disabled={busy !== null}
                                                                className="flex w-full items-center gap-1.5 rounded-md px-2 py-1.5 text-left text-[11px] font-medium text-foreground transition-colors hover:bg-border-subtle disabled:opacity-40"
                                                                title="按 DOI 从 Unpaywall / OpenAlex / Semantic Scholar / Europe PMC / arXiv 抓取开放获取全文（不绕过付费墙）"
                                                            >
                                                                {busy === `fulltext-${entry.id}` ? (
                                                                    <Loader2 className="h-3 w-3 animate-spin" />
                                                                ) : (
                                                                    <Globe className="h-3 w-3" />
                                                                )}
                                                                抓取全文
                                                            </button>
                                                        )}
                                                        <div className="my-1 h-px bg-border-subtle" />
                                                        <button
                                                            type="button"
                                                            onClick={(event) => {
                                                                closeRowMenu(event);
                                                                setPendingDelete(entry);
                                                            }}
                                                            disabled={busy !== null}
                                                            className="flex w-full items-center gap-1.5 rounded-md px-2 py-1.5 text-left text-[11px] font-medium text-danger transition-colors hover:bg-danger/10 disabled:opacity-40"
                                                            title="从项目文献库移除"
                                                        >
                                                            <Trash2 className="h-3 w-3" />
                                                            删除
                                                        </button>
                                                    </div>
                                                </details>
                                            </div>
                                        </div>
                                    </li>
                                );
                            })}
                        </ul>
                    )}

                    {filteredTotal > PAGE_SIZE && (
                        <div className="flex items-center justify-between border-t border-border-subtle px-4 py-2.5 text-[11px] text-secondary">
                            <span>
                                第 {pageIndex} / {pageCount} 页
                            </span>
                            <div className="flex items-center gap-1">
                                <button
                                    type="button"
                                    onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}
                                    disabled={offset === 0 || loading}
                                    className="grid h-7 w-7 place-items-center rounded-full border border-border transition-colors hover:bg-border-subtle disabled:opacity-40"
                                    aria-label="上一页"
                                >
                                    <ChevronLeft className="h-3.5 w-3.5" />
                                </button>
                                <button
                                    type="button"
                                    onClick={() => setOffset(offset + PAGE_SIZE)}
                                    disabled={offset + PAGE_SIZE >= filteredTotal || loading}
                                    className="grid h-7 w-7 place-items-center rounded-full border border-border transition-colors hover:bg-border-subtle disabled:opacity-40"
                                    aria-label="下一页"
                                >
                                    <ChevronRight className="h-3.5 w-3.5" />
                                </button>
                            </div>
                        </div>
                    )}
                </section>
            ) : section === "online" ? (
                <div className="space-y-3">
                    {/* 在线检索 */}
                    <section className="rounded-xl border border-border-subtle bg-surface p-4">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                            <h3 className="flex items-center gap-1.5 text-[13px] font-semibold text-foreground">
                                <Search className="h-3.5 w-3.5" />
                                在线检索文献
                            </h3>
                            <div className="flex flex-wrap items-center gap-1.5">
                                <button
                                    type="button"
                                    onClick={() => setAiStrategyOpen(true)}
                                    className="inline-flex items-center gap-1 rounded-full border border-accent/40 bg-accent-soft px-3 py-1 text-[11px] font-medium text-accent transition-opacity hover:opacity-90"
                                    title="根据研究问题 / 关键词 / 目标期刊生成 3-5 条可执行检索式（只读建议）"
                                >
                                    <Sparkles className="h-3 w-3" />
                                    AI 生成检索式
                                </button>
                                <button
                                    type="button"
                                    onClick={() => setManualOpen((open) => !open)}
                                    className="inline-flex items-center gap-1 rounded-full border border-border px-3 py-1 text-[11px] font-medium text-foreground transition-colors hover:bg-border-subtle"
                                >
                                    <Plus className="h-3 w-3" />
                                    手动添加
                                </button>
                            </div>
                        </div>

                        <form
                            onSubmit={(e) => {
                                e.preventDefault();
                                void search();
                            }}
                            className="mt-3 flex flex-col gap-2 sm:flex-row sm:items-center"
                        >
                            <div className="relative min-w-0 flex-1">
                                <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-tertiary" />
                                <input
                                    value={keyword}
                                    onChange={(e) => setKeyword(e.target.value)}
                                    placeholder="标题、作者或关键词（英文命中率更高）"
                                    className="field h-9 w-full py-0 pl-8 text-[12px]"
                                />
                            </div>
                            <button
                                type="submit"
                                disabled={searching || !keyword.trim()}
                                className="inline-flex h-9 w-full shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-full bg-foreground px-4 text-[12px] font-medium text-surface transition-opacity hover:opacity-90 disabled:opacity-40 sm:w-auto"
                            >
                                {searching && <Loader2 className="h-3 w-3 animate-spin" />}
                                {searching ? "检索中…" : "检索"}
                            </button>
                        </form>

                        <div className="mt-2 flex flex-wrap items-center gap-1.5">
                            <span className="text-[11px] text-tertiary">检索源（多选）：</span>
                            {SEARCH_SOURCE_OPTIONS.map((option) => {
                                const active = sources.includes(option.value);
                                return (
                                    <label
                                        key={option.value}
                                        className={`inline-flex cursor-pointer items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition-colors ${
                                            active
                                                ? "border-accent/40 bg-accent-soft text-accent"
                                                : "border-border text-secondary hover:bg-border-subtle hover:text-foreground"
                                        }`}
                                        title={
                                            active && sources.length === 1
                                                ? "至少保留一个检索源"
                                                : `${active ? "取消" : "启用"} ${option.label}`
                                        }
                                    >
                                        <input
                                            type="checkbox"
                                            checked={active}
                                            onChange={() => toggleSource(option.value)}
                                            className="h-3 w-3 accent-current"
                                        />
                                        {option.label}
                                    </label>
                                );
                            })}
                        </div>

                        {searchNote && <p className="mt-2 text-[11px] text-warning">{searchNote}</p>}
                        {searchError && (
                            <div className="mt-2">
                                <ErrorBanner message={searchError} />
                            </div>
                        )}

                        {manualOpen && (
                            <div className="mt-3 space-y-2 rounded-lg border border-border-subtle bg-border-subtle/30 p-3">
                                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                                    <label className="text-[11px] text-secondary">
                                        标题 <span className="text-danger">*</span>
                                        <input
                                            value={manualTitle}
                                            onChange={(e) => setManualTitle(e.target.value)}
                                            maxLength={500}
                                            className="field mt-1 h-8 py-0 text-[12px]"
                                            placeholder="文献标题"
                                        />
                                    </label>
                                    <label className="text-[11px] text-secondary">
                                        作者（逗号分隔）
                                        <input
                                            value={manualAuthors}
                                            onChange={(e) => setManualAuthors(e.target.value)}
                                            className="field mt-1 h-8 py-0 text-[12px]"
                                            placeholder="San Zhang, Si Li"
                                        />
                                    </label>
                                    <label className="text-[11px] text-secondary">
                                        年份
                                        <input
                                            value={manualYear}
                                            onChange={(e) => setManualYear(e.target.value.replace(/[^0-9]/g, ""))}
                                            maxLength={4}
                                            className="field mt-1 h-8 py-0 text-[12px]"
                                            placeholder="2024"
                                        />
                                    </label>
                                    <label className="text-[11px] text-secondary">
                                        期刊 / 会议
                                        <input
                                            value={manualVenue}
                                            onChange={(e) => setManualVenue(e.target.value)}
                                            className="field mt-1 h-8 py-0 text-[12px]"
                                            placeholder="NeurIPS"
                                        />
                                    </label>
                                    <label className="text-[11px] text-secondary">
                                        DOI
                                        <input
                                            value={manualDoi}
                                            onChange={(e) => setManualDoi(e.target.value)}
                                            className="field mt-1 h-8 py-0 text-[12px]"
                                            placeholder="10.1000/xyz"
                                        />
                                    </label>
                                    <label className="text-[11px] text-secondary">
                                        URL
                                        <input
                                            value={manualUrl}
                                            onChange={(e) => setManualUrl(e.target.value)}
                                            className="field mt-1 h-8 py-0 text-[12px]"
                                            placeholder="https://…"
                                        />
                                    </label>
                                </div>
                                <div className="flex items-center justify-between">
                                    <p className="text-[11px] text-tertiary">只填写确定的信息，不要编造 DOI/作者/年份。</p>
                                    <button
                                        type="button"
                                        onClick={() => void submitManual()}
                                        disabled={busy !== null || !manualTitle.trim()}
                                        className="inline-flex items-center gap-1 rounded-full bg-accent px-3 py-1.5 text-[11px] font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-40"
                                    >
                                        {busy === "manual" && <Loader2 className="h-3 w-3 animate-spin" />}
                                        加入文献库
                                    </button>
                                </div>
                            </div>
                        )}

                        {hits.length > 0 && (
                            <ul className="mt-3 space-y-2">
                                {hits.map((hit) => (
                                    <li
                                        key={`${hit.source}:${hit.title}:${hit.doi ?? ""}`}
                                        className="flex flex-col gap-1 rounded-lg border border-border-subtle p-2.5 sm:flex-row sm:items-start"
                                    >
                                        <div className="min-w-0 flex-1">
                                            <div className="text-[13px] font-medium break-words text-foreground">
                                                《{hit.title}》
                                            </div>
                                            <div className="mt-0.5 text-[11px] text-secondary">
                                                {authorsLine(hit.authors)}
                                                {hit.year ? `｜${hit.year}` : ""}
                                                {hit.venue ? `｜${hit.venue}` : ""}
                                            </div>
                                            <div className="mt-1 flex flex-wrap items-center gap-1.5">
                                                <Pill>{LITERATURE_SOURCE_LABELS[hit.source] ?? hit.source}</Pill>
                                                <Pill className="bg-warning/10 text-warning">未核验</Pill>
                                                {hit.doi && (
                                                    <span className="text-[11px] text-tertiary">DOI: {hit.doi}</span>
                                                )}
                                                {hit.url && (
                                                    <a
                                                        href={hit.url}
                                                        target="_blank"
                                                        rel="noreferrer"
                                                        className="inline-flex items-center gap-0.5 text-[11px] text-accent hover:underline"
                                                    >
                                                        链接 <ExternalLink className="h-2.5 w-2.5" />
                                                    </a>
                                                )}
                                            </div>
                                        </div>
                                        <button
                                            type="button"
                                            onClick={() => void addHit(hit)}
                                            disabled={busy !== null}
                                            className="inline-flex shrink-0 items-center gap-1 self-start rounded-full border border-border px-3 py-1 text-[11px] font-medium text-foreground transition-colors hover:bg-border-subtle disabled:opacity-40"
                                        >
                                            {busy === `hit-${hit.title}` ? (
                                                <Loader2 className="h-3 w-3 animate-spin" />
                                            ) : (
                                                <Plus className="h-3 w-3" />
                                            )}
                                            加入
                                        </button>
                                    </li>
                                ))}
                            </ul>
                        )}
                        {searched && hits.length === 0 && !searching && (
                            <p className="mt-3 text-[12px] text-tertiary">
                                没有检索到相关文献，可换更通用的英文关键词，或用「手动添加」录入。
                            </p>
                        )}
                    </section>

                    {/* 保存检索式（P1） */}
                    <SavedSearchPanel
                        projectId={projectId}
                        currentQuery={keyword}
                        currentSources={sources}
                        onUseSearch={(query, nextSources) => {
                            setKeyword(query);
                            const allowed = nextSources.filter((item): item is AcademicSearchSource =>
                                SEARCH_SOURCE_OPTIONS.some((option) => option.value === item),
                            );
                            if (allowed.length > 0) setSources(allowed);
                        }}
                        onHits={(nextHits, label) => {
                            setHits(nextHits);
                            setSearched(true);
                            setSearchNote(`重跑保存检索式「${label}」的命中结果`);
                        }}
                        onNotice={flash}
                    />
                </div>
            ) : section === "screening" ? (
                <div className="space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border-subtle bg-surface px-3.5 py-2.5">
                        <p className="min-w-0 text-[11px] leading-relaxed text-secondary">
                            系统综述流程：先维护纳排标准与 reviewer，再到「项目文献」列表的行「更多 → 筛选」
                            逐条标记 纳入 / 待定 / 排除（排除必填原因）；PRISMA 计数会随判定更新。
                        </p>
                        <button
                            type="button"
                            onClick={() => setAiScreeningOpen(true)}
                            className="inline-flex shrink-0 items-center gap-1 rounded-full border border-accent/40 bg-accent-soft px-3 py-1 text-[11px] font-medium text-accent transition-opacity hover:opacity-90"
                            title="AI 依据纳排标准与摘要批量给出 include/exclude/maybe 建议；逐条「采纳」才落库"
                        >
                            <Wand2 className="h-3 w-3" />
                            AI 筛选建议
                        </button>
                    </div>
                    <ScreeningPanel
                        projectId={projectId}
                        refreshToken={screeningRefreshToken}
                        onNotice={flash}
                    />
                </div>
            ) : (
                <GlobalLibraryPanel
                    projectId={projectId}
                    defaultExpanded
                    onNotice={flash}
                    onChanged={async () => {
                        await load();
                        await onChanged();
                    }}
                />
            )}

            <ConfirmDialog
                open={pendingDelete !== null}
                title="移除文献"
                message={
                    pendingDelete
                        ? `确认从项目文献库移除 [${pendingDelete.citeKey}]《${pendingDelete.title}》？正文中的引用不会自动清理。`
                        : undefined
                }
                confirmLabel="移除"
                danger
                busy={busy !== null}
                onCancel={() => setPendingDelete(null)}
                onConfirm={() => {
                    const target = pendingDelete;
                    if (target) void remove(target);
                }}
            />

            <Modal
                open={exportText !== null}
                title="项目文献库 BibTeX"
                icon={Download}
                onClose={() => setExportText(null)}
                width="max-w-[720px]"
            >
                <div className="space-y-3">
                    <p className="text-[12px] text-secondary">共 {total} 篇。可直接复制粘贴为 .bib 文件。</p>
                    <textarea
                        readOnly
                        value={exportText ?? ""}
                        rows={16}
                        className="field resize-y font-mono text-[11px]"
                        onFocus={(e) => e.currentTarget.select()}
                    />
                    {copyHint && <p className="text-[11px] text-success">{copyHint}</p>}
                    <div className="flex items-center justify-end gap-2">
                        <button
                            type="button"
                            onClick={() => setExportText(null)}
                            className="rounded-full px-3 py-1.5 text-[12px] font-medium text-secondary transition-colors hover:bg-border-subtle hover:text-foreground"
                        >
                            关闭
                        </button>
                        <button
                            type="button"
                            onClick={() => void copy(exportText ?? "", "已复制 BibTeX")}
                            className="inline-flex items-center gap-1 rounded-full border border-border px-3 py-1.5 text-[12px] font-medium text-foreground transition-colors hover:bg-border-subtle"
                        >
                            <Copy className="h-3 w-3" />
                            复制
                        </button>
                        <button
                            type="button"
                            onClick={() =>
                                downloadText(
                                    `${projectId}-literature.bib`,
                                    exportText ?? "",
                                    "application/x-bibtex;charset=utf-8",
                                )
                            }
                            className="inline-flex items-center gap-1 rounded-full bg-accent px-3 py-1.5 text-[12px] font-medium text-white transition-opacity hover:opacity-90"
                        >
                            <Download className="h-3 w-3" />
                            下载 .bib
                        </button>
                    </div>
                </div>
            </Modal>

            <ScreeningDecisionDialog
                open={decisionDialogOpen && decisionEntry !== null}
                projectId={projectId}
                entry={decisionEntry}
                existing={decisionEntry ? (decisionsByLiterature.get(decisionEntry.id) ?? []) : []}
                onClose={() => setDecisionDialogOpen(false)}
                onSaved={(saved) => {
                    setDecisions((current) => upsertDecision(current, saved));
                    setScreeningRefreshToken((token) => token + 1);
                    flash(
                        `《${decisionEntry?.title ?? "文献"}》已记录判定「${DECISION_LABELS[saved.decision]}」（${saved.stage === "full_text" ? "全文" : "标题摘要"}阶段）`,
                    );
                }}
            />

            <QualityAppraisalDialog
                open={qualityDialogOpen && qualityEntry !== null}
                projectId={projectId}
                entry={qualityEntry}
                existing={qualityAppraisals}
                onClose={() => setQualityDialogOpen(false)}
                onSaved={(appraisal) => {
                    mergeQuality(appraisal);
                    flash(`《${qualityEntry?.title ?? "文献"}》质量评价已保存`);
                }}
            />

            <CitationGraphDialog
                open={citationOpen}
                entry={citationEntry}
                onClose={() => setCitationOpen(false)}
            />

            {/* 阅读弹窗（plan/1.0.29）：行主操作「阅读」；弹窗内可抓取全文或跳到 AI 总结 */}
            <LiteratureReaderDialog
                open={readerOpen && readerEntry !== null}
                projectId={projectId}
                reference={readerEntry ? readerEntry.id || readerEntry.citeKey : ""}
                onClose={() => setReaderOpen(false)}
                onRequestSummary={(entry) => {
                    setReaderOpen(false);
                    openAiSummary(entry);
                }}
                onChanged={async () => {
                    await load();
                }}
            />

            {/* AI 科研助手（plan/1.0.27）：输出只读；「使用」「采纳」显式触发 */}
            <AiSearchStrategyDialog
                open={aiStrategyOpen}
                projectId={projectId}
                onClose={() => setAiStrategyOpen(false)}
                onUse={applyGeneratedSearch}
            />

            <AiLiteratureSummaryDialog
                open={aiSummaryOpen}
                projectId={projectId}
                entry={aiSummaryEntry}
                onClose={() => setAiSummaryOpen(false)}
                onSaved={async () => {
                    await load();
                }}
            />

            <AiSavedLiteratureSummaryDialog
                open={savedSummaryEntry !== null}
                entry={savedSummaryEntry}
                onClose={() => setSavedSummaryEntry(null)}
            />

            {/* AI 批量总结未总结文献（plan/1.0.28）：完成后刷新列表 */}
            <AiLiteratureBatchSummaryDialog
                open={aiBatchOpen}
                projectId={projectId}
                entries={allEntries}
                total={total}
                onClose={() => setAiBatchOpen(false)}
                onCompleted={async () => {
                    await load();
                }}
            />

            <AiScreeningSuggestionsDialog
                open={aiScreeningOpen}
                projectId={projectId}
                onClose={() => setAiScreeningOpen(false)}
                onAdopted={(saved, suggestion) => {
                    setDecisions((current) => upsertDecision(current, saved));
                    setScreeningRefreshToken((token) => token + 1);
                    flash(
                        `已采纳 AI 建议：《${suggestion.title || suggestion.citeKey || "文献"}》标记为「${DECISION_LABELS[saved.decision]}」（标题摘要阶段）`,
                    );
                }}
            />
        </div>
    );
}
