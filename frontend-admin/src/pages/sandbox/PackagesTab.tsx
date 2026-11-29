// 沙箱「依赖管理」Tab（smart sandbox，docs/smart-sandbox.md §4/§5）。
//
// 页面只消费 app-admin 代理的 /api/sandbox/packages*：active 包层、已安装包、
// 缺失依赖榜单、解析预览（依赖树/冲突/体积）、一键安装（进度轮询 + 构建日志）、
// 历史任务与回滚。依赖输入走 PackagePicker（后端包索引搜索 + 版本选择），并保留
// 「手动输入 spec」兜底；依赖树与最终 spec 一律由后端解析，这里没有任何 shell 输入。
// 日志统一用 PackageLogView（ANSI 清洗 / 自动滚动 / 复制 / .log 下载）。
//
// viewer 只读：解析/安装/回滚/加入安装都包在 AdminGate 内禁用（后端 403 兜底）。
// app-sandbox 尚未实现 /packages 路由时（本仓库首次落地阶段的真实状态），代理
// 返回 404/502/503，页面降级为「功能未启用」空态而不是报错白屏。

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Alert,
  App as AntApp,
  Button,
  Card,
  Descriptions,
  Drawer,
  Empty,
  Input,
  Modal,
  Popconfirm,
  Progress,
  Select,
  Space,
  Spin,
  Statistic,
  Table,
  Tag,
  Tooltip,
  Typography,
} from "antd";
import {
  CloudDownloadOutlined,
  HistoryOutlined,
  PlusOutlined,
  ReloadOutlined,
  RollbackOutlined,
  SearchOutlined,
} from "@ant-design/icons";
import type { ColumnsType } from "antd/es/table";
import {
  sandboxApi,
  type SandboxInstalledPackage,
  type SandboxPackageEvent,
  type SandboxPackageJob,
  type SandboxPackagesView,
  type SandboxResolvedPackage,
  type SandboxResolvedTree,
} from "../../api/sandbox";
import { formatSize, formatTime } from "../../components/format";
import { AdminGate, errStatus, errText, isFeatureUnavailable, statusTag } from "./common";
import PackageLogView from "./PackageLogView";
import PackagePicker, {
  MAX_PACKAGE_SELECTIONS,
  mergePackageSpecs,
  type PackageSelection,
} from "./PackagePicker";

/** 任务终态。 */
const TERMINAL_STATUS = new Set(["published", "failed"]);

const JOB_KIND_LABEL: Record<string, string> = {
  resolve: "解析",
  install: "安装",
};

const EVENT_SOURCE: Record<string, { label: string; color: string }> = {
  blocked_install: { label: "被拦截安装", color: "orange" },
  import_error: { label: "导入缺失", color: "volcano" },
};

/** 解析/安装进度百分比（按控制层状态推演；stage 文本负责细节）。 */
function jobPercent(status: string | undefined): number {
  switch (status) {
    case "queued":
      return 15;
    case "resolving":
      return 45;
    case "installing":
      return 75;
    case "published":
      return 100;
    case "failed":
      return 100;
    default:
      return 0;
  }
}

/** 解析结果的 packages → 选择卡片（按名称去重，保留解析器给出的版本）。 */
function selectionsFromResolved(packages: SandboxResolvedPackage[]): PackageSelection[] {
  const seen = new Set<string>();
  const selections: PackageSelection[] = [];
  for (const pkg of packages) {
    const key = pkg.name.toLowerCase();
    if (!pkg.name || seen.has(key)) continue;
    seen.add(key);
    selections.push({ name: pkg.name, version: pkg.version || undefined });
  }
  return selections;
}

/** 安装/解析请求的最终 spec 列表（选择卡片 + 手动 spec 兜底，已去重）。 */
function collectSpecs(selections: PackageSelection[], manualSpecs: string): string[] {
  return mergePackageSpecs(selections, manualSpecs);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(resolve, ms);
  });
}

/**
 * 轮询一个构建任务直到 published/failed。onUpdate 每轮渲染最新状态；
 * maxRounds 兜底 5 分钟（构建包层可能较慢，但不无限轮询）。
 */
async function pollJob(
  jobId: string,
  onUpdate: (job: SandboxPackageJob) => void,
  isCancelled: () => boolean,
): Promise<SandboxPackageJob | null> {
  for (let round = 0; round < 200; round += 1) {
    if (isCancelled()) return null;
    const job = await sandboxApi.packageJob(jobId);
    onUpdate(job);
    if (TERMINAL_STATUS.has(job.status ?? "")) return job;
    if (round < 199) {
      await sleep(1500);
      if (isCancelled()) return null;
    }
  }
  throw new Error("任务轮询超时（5 分钟），请到「历史任务」查看最终状态");
}

function activeLayerVolumePercent(layer: SandboxPackagesView["layer"] | undefined): number {
  const used = layer?.used_bytes ?? 0;
  const max = layer?.max_bytes ?? 0;
  if (max <= 0) return 0;
  return Math.min(100, Math.round((used / max) * 100));
}

/** 当前生效包层摘要。 */
function ActiveLayerCard({ view }: { view: SandboxPackagesView | null }) {
  const active = view?.active;
  const layer = view?.layer;
  const specs = active?.specs ?? [];
  return (
    <Card
      size="small"
      title="当前生效包层"
      extra={<Typography.Text type="secondary">全局只读，新 lease 立即生效</Typography.Text>}
    >
      {!active || !active.build_id ? (
        <Empty
          image={Empty.PRESENTED_IMAGE_SIMPLE}
          description="尚未构建自定义包层，沙箱使用镜像内置依赖"
        />
      ) : (
        <>
          <Descriptions size="small" bordered column={3}>
            <Descriptions.Item label="构建 ID">
              <Typography.Text code copyable={{ text: active.build_id }}>
                {active.build_id}
              </Typography.Text>
            </Descriptions.Item>
            <Descriptions.Item label="包层路径">
              <Typography.Text code>{active.subpath || "-"}</Typography.Text>
            </Descriptions.Item>
            <Descriptions.Item label="Python 版本">{active.python_version || "-"}</Descriptions.Item>
            <Descriptions.Item label="激活时间">{formatTime(active.activated_at)}</Descriptions.Item>
            <Descriptions.Item label="已安装包数">{active.package_count ?? view?.packages?.length ?? 0} 个</Descriptions.Item>
            <Descriptions.Item label="包层总体积">{formatSize(active.total_size_bytes ?? 0)}</Descriptions.Item>
          </Descriptions>
          {specs.length > 0 && (
            <div style={{ marginTop: 12 }}>
              <Typography.Text type="secondary">安装来源 spec：</Typography.Text>
              <Space wrap size={4} style={{ marginTop: 6 }}>
                {specs.map((spec) => (
                  <Tag key={spec} color="blue">
                    {spec}
                  </Tag>
                ))}
              </Space>
            </div>
          )}
          <div style={{ marginTop: 12 }}>
            <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 4 }}>
              <Typography.Text type="secondary">包层卷用量</Typography.Text>
              <Typography.Text type="secondary">
                {formatSize(layer?.used_bytes ?? 0)} / {formatSize(layer?.max_bytes ?? 0)}
                {layer?.volume ? `（${layer.volume}）` : ""}
              </Typography.Text>
            </div>
            <Progress
              percent={activeLayerVolumePercent(layer)}
              status={activeLayerVolumePercent(layer) >= 100 ? "exception" : "normal"}
            />
          </div>
        </>
      )}
    </Card>
  );
}

/** 依赖解析/安装共用的任务进度块。 */
function JobProgress({
  job,
  error,
  title,
}: {
  job: SandboxPackageJob | null;
  error: string | null;
  title: string;
}) {
  if (!job) {
    if (!error) return null;
    return <Alert type="error" showIcon message={title + "失败"} description={error} style={{ marginTop: 16 }} />;
  }
  return (
    <div style={{ marginTop: 16 }}>
      {error ? (
        <Alert type="error" showIcon message={title + "失败"} description={error} style={{ marginBottom: 12 }} />
      ) : null}
      <Progress
        percent={jobPercent(job.status)}
        status={job.status === "failed" ? "exception" : job.status === "published" ? "success" : "active"}
      />
      {job.error ? <Alert type="error" showIcon message={job.error} style={{ marginTop: 8, marginBottom: 12 }} /> : null}
      <div style={{ marginTop: 12 }}>
        <PackageLogView
          title={title + "日志"}
          log={job.log}
          status={job.status}
          stage={job.stage}
          jobId={job.id}
          createdAt={job.created_at}
          startedAt={job.started_at}
          finishedAt={job.finished_at}
        />
      </div>
    </div>
  );
}

interface LoadError {
  message: string;
  unavailable: boolean;
  status: number;
}

/** 包名/模块名归一化：numpy、NumPy、numpy==2.5.5、python_docx 视为同一目标。 */
function normalizePackageName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .split(/[=<>!~\s\[]/)[0]
    .replace(/_/g, "-");
}

export default function PackagesTab({ isAdmin }: { isAdmin: boolean }) {
  const { message } = AntApp.useApp();
  const [view, setView] = useState<SandboxPackagesView | null>(null);
  const [viewError, setViewError] = useState<LoadError | null>(null);
  const [events, setEvents] = useState<SandboxPackageEvent[]>([]);
  const [eventsError, setEventsError] = useState<string | null>(null);
  const [jobs, setJobs] = useState<SandboxPackageJob[]>([]);
  const [jobsError, setJobsError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [reloadToken, setReloadToken] = useState(0);
  const [pkgSearch, setPkgSearch] = useState("");
  const [eventSource, setEventSource] = useState("");

  // 缺失依赖榜是历史累计事件；包层更新后旧记录仍会保留。这里用当前包清单
  // 标记“已安装”，避免管理员看到 numpy 已安装却还出现在缺失榜的困惑。
  const installedPackageNames = useMemo(
    () => new Set((view?.packages ?? []).map((pkg) => normalizePackageName(pkg.name))),
    [view],
  );
  const isInstalledEvent = useCallback(
    (row: SandboxPackageEvent) =>
      [row.name, row.module].some(
        (value) => !!value && installedPackageNames.has(normalizePackageName(value)),
      ),
    [installedPackageNames],
  );

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const data = await sandboxApi.packages();
      setView(data);
      setViewError(null);
    } catch (err) {
      setView(null);
      setViewError({
        message: errText(err, "加载包层失败"),
        unavailable: isFeatureUnavailable(err),
        status: errStatus(err),
      });
    }
    try {
      const data = await sandboxApi.packageEvents({ limit: 100, source: eventSource || undefined });
      setEvents(data.items ?? []);
      setEventsError(null);
    } catch (err) {
      setEvents([]);
      setEventsError(errText(err, "加载缺失依赖统计失败"));
    }
    try {
      const data = await sandboxApi.packageJobs({ limit: 20 });
      setJobs(data.items ?? []);
      setJobsError(null);
    } catch (err) {
      setJobs([]);
      setJobsError(errText(err, "加载历史任务失败"));
    }
    setLoading(false);
  }, [eventSource]);

  useEffect(() => {
    void load();
  }, [load, reloadToken]);

  const refresh = () => setReloadToken((t) => t + 1);

  const filteredPackages = useMemo(() => {
    const keyword = pkgSearch.trim().toLowerCase();
    const packages = view?.packages ?? [];
    if (!keyword) return packages;
    return packages.filter((pkg) => pkg.name.toLowerCase().includes(keyword));
  }, [pkgSearch, view]);

  // —— 解析预览 ——
  const [resolveOpen, setResolveOpen] = useState(false);
  const [resolveSelections, setResolveSelections] = useState<PackageSelection[]>([]);
  const [resolveManualSpecs, setResolveManualSpecs] = useState("");
  const [resolvePython, setResolvePython] = useState("3.12");
  const [resolveBusy, setResolveBusy] = useState(false);
  const [resolveJob, setResolveJob] = useState<SandboxPackageJob | null>(null);
  const [resolveTree, setResolveTree] = useState<SandboxResolvedTree | null>(null);
  const [resolveError, setResolveError] = useState<string | null>(null);

  const openResolve = () => {
    setResolveOpen(true);
    setResolveSelections([]);
    setResolveManualSpecs("");
    setResolveJob(null);
    setResolveTree(null);
    setResolveError(null);
  };

  const runResolve = async () => {
    const specs = collectSpecs(resolveSelections, resolveManualSpecs);
    if (specs.length === 0) {
      message.warning("请选择或输入至少一个依赖，例如 requests==2.32.3");
      return;
    }
    if (specs.length > 30) {
      message.warning("一次最多解析 30 个依赖（后端限制），当前 " + specs.length + " 个");
      return;
    }
    setResolveBusy(true);
    setResolveJob(null);
    setResolveTree(null);
    setResolveError(null);
    try {
      const started = await sandboxApi.resolvePackages({
        specs,
        python: resolvePython.trim() || undefined,
      });
      const jobId = started.job_id ?? started.jobId;
      if (!jobId) throw new Error("上游未返回解析任务 ID");
      const job = await pollJob(jobId, setResolveJob, () => false);
      if (!job) return;
      if (job.status === "failed") {
        setResolveError(job.error || "依赖解析失败");
        refresh(); // 失败任务也要出现在历史任务里
        return;
      }
      refresh();
      setResolveTree(job.resolved ?? null);
      if (!job.resolved) {
        setResolveError("解析完成但上游未返回依赖树（resolved 为空），请检查控制层版本");
      }
    } catch (err) {
      setResolveError(errText(err, "依赖解析请求失败"));
    } finally {
      setResolveBusy(false);
    }
  };

  /**
   * 解析结果一键转安装：把解析树里的精确 name/version 回填为安装选择卡片。
   * 解析树包含传递依赖，可能超过选择器 20 个上限：21..30 个时前 20 个做卡片、
   * 其余进「手动 spec」；超过后端单次 30 个上限时回退到本次解析的直接依赖。
   */
  const installFromResolve = () => {
    const resolved = resolveTree?.packages ?? resolveJob?.resolved?.packages ?? [];
    setResolveOpen(false);
    const selections = selectionsFromResolved(resolved);
    const directPreset = { selections: resolveSelections, manualSpecs: resolveManualSpecs };
    if (selections.length === 0) {
      openInstall(directPreset);
      return;
    }
    if (selections.length <= MAX_PACKAGE_SELECTIONS) {
      openInstall({ selections });
      return;
    }
    if (selections.length <= 30) {
      const cards = selections.slice(0, MAX_PACKAGE_SELECTIONS);
      const rest = selections
        .slice(MAX_PACKAGE_SELECTIONS)
        .map((item) => (item.version ? item.name + "==" + item.version : item.name))
        .join("\n");
      openInstall({ selections: cards, manualSpecs: rest });
      message.info(
        "解析结果共 " + selections.length + " 个依赖：前 " + MAX_PACKAGE_SELECTIONS + " 个显示为卡片，其余已填入手动 spec",
      );
      return;
    }
    // 整棵依赖树超过后端单次 30 个 spec 上限，回填直接依赖交由后端重新解析，避免不可提交。
    openInstall(directPreset);
    message.warning(
      "解析结果共 " + selections.length + " 个依赖，超过单次安装上限 30 个；已回填本次解析的直接依赖，请确认后再安装",
    );
  };

  // —— 安装 ——
  const [installOpen, setInstallOpen] = useState(false);
  const [installSelections, setInstallSelections] = useState<PackageSelection[]>([]);
  const [installManualSpecs, setInstallManualSpecs] = useState("");
  const [installNote, setInstallNote] = useState("");
  const [installBusy, setInstallBusy] = useState(false);
  const [installJob, setInstallJob] = useState<SandboxPackageJob | null>(null);
  const [installError, setInstallError] = useState<string | null>(null);
  const installToken = useRef(0);

  /** 打开安装弹窗，可预填选择卡片 / 手动 spec（缺失依赖「加入安装」也走这里）。 */
  function openInstall(preset: { selections?: PackageSelection[]; manualSpecs?: string } = {}) {
    setInstallOpen(true);
    setInstallSelections(preset.selections ?? []);
    setInstallManualSpecs(preset.manualSpecs ?? "");
    setInstallNote("");
    setInstallJob(null);
    setInstallError(null);
    setInstallBusy(false);
  }

  /** 安装请求的最终 spec（选择卡片 + 手动 spec），用于确认摘要与实际提交。 */
  const installSpecsPreview = useMemo(
    () => collectSpecs(installSelections, installManualSpecs),
    [installManualSpecs, installSelections],
  );

  const closeInstall = () => {
    if (installBusy) return; // 构建中不允许关闭，避免丢失进度
    installToken.current += 1;
    setInstallOpen(false);
  };

  const runInstall = async () => {
    const specs = installSpecsPreview;
    if (specs.length === 0) {
      message.warning("请选择或填写至少一个依赖，例如 requests==2.32.3");
      return;
    }
    if (specs.length > 30) {
      message.warning("一次最多安装 30 个依赖（后端限制），当前 " + specs.length + " 个，请从手动 spec 中删减");
      return;
    }
    setInstallBusy(true);
    setInstallJob(null);
    setInstallError(null);
    const token = (installToken.current += 1);
    const isCancelled = () => installToken.current !== token;
    try {
      const started = await sandboxApi.installPackages({
        specs,
        note: installNote.trim() || undefined,
      });
      const jobId = started.job_id ?? started.jobId;
      if (!jobId) throw new Error("上游未返回安装任务 ID");
      const job = await pollJob(jobId, setInstallJob, isCancelled);
      if (!job) return;
      if (job.status === "failed") {
        setInstallError(job.error || "包层构建失败，请查看构建日志");
        refresh(); // 失败任务也要出现在历史任务里
        return;
      }
      message.success("新包层已发布，新 lease 立即生效");
      refresh();
    } catch (err) {
      if (!isCancelled()) setInstallError(errText(err, "安装请求失败"));
    } finally {
      if (!isCancelled()) setInstallBusy(false);
    }
  };

  // —— 任务日志 ——
  const [jobDetail, setJobDetail] = useState<SandboxPackageJob | null>(null);
  const [jobDetailOpen, setJobDetailOpen] = useState(false);
  const [jobDetailError, setJobDetailError] = useState<string | null>(null);
  const [rollbackBusyId, setRollbackBusyId] = useState<string | null>(null);

  const openJobDetail = async (row: SandboxPackageJob) => {
    setJobDetailOpen(true);
    setJobDetail(null);
    setJobDetailError(null);
    try {
      setJobDetail(await sandboxApi.packageJob(row.id));
    } catch (err) {
      setJobDetailError(errText(err, "加载任务详情失败"));
    }
  };

  const rollback = async (row: SandboxPackageJob) => {
    setRollbackBusyId(row.id);
    try {
      await sandboxApi.rollbackPackages(row.id, "console rollback");
      message.success("已回滚到该构建");
      refresh();
    } catch (err) {
      message.error(errText(err, "回滚失败"));
    } finally {
      setRollbackBusyId(null);
    }
  };

  const installedColumns: ColumnsType<SandboxInstalledPackage> = [
    {
      title: "包名",
      dataIndex: "name",
      render: (name: string) => <Typography.Text strong>{name}</Typography.Text>,
    },
    { title: "版本", dataIndex: "version", width: 160, render: (v?: string) => v || "-" },
    { title: "体积", dataIndex: "size_bytes", width: 110, align: "right", render: (v?: number) => formatSize(v ?? 0) },
    { title: "来源", dataIndex: "source", width: 120, render: (v?: string) => v || "-" },
    { title: "安装时间", dataIndex: "installed_at", width: 170, render: (v?: string | null) => formatTime(v) },
    { title: "构建 ID", dataIndex: "build_id", width: 130, ellipsis: true, render: (v?: string) => (v ? <Typography.Text code>{v}</Typography.Text> : "-") },
  ];

  const eventColumns: ColumnsType<SandboxPackageEvent> = [
    {
      title: "依赖 / 模块",
      key: "name",
      render: (_, row) => (
        <Space direction="vertical" size={0}>
          <Space size={6}>
            <Typography.Text strong>{row.name || row.module || "-"}</Typography.Text>
            {isInstalledEvent(row) ? <Tag color="green">已安装</Tag> : null}
          </Space>
          {row.module && row.module !== row.name ? (
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              模块 {row.module}
            </Typography.Text>
          ) : null}
        </Space>
      ),
    },
    {
      title: "来源",
      dataIndex: "source",
      width: 130,
      render: (source?: string) => {
        const meta = source ? EVENT_SOURCE[source] : undefined;
        return <Tag color={meta?.color ?? "default"}>{meta?.label ?? source ?? "-"}</Tag>;
      },
    },
    {
      title: "次数",
      dataIndex: "count",
      width: 90,
      align: "right",
      defaultSortOrder: "descend",
      sorter: (a, b) => (a.count ?? 0) - (b.count ?? 0),
      render: (v?: number) => <Typography.Text strong>{v ?? 0}</Typography.Text>,
    },
    { title: "最近出现", dataIndex: "last_seen_at", width: 170, render: (v?: string | null) => formatTime(v) },
    {
      title: "样例",
      key: "sample",
      render: (_, row) => {
        const parts = [
          row.sample_uid !== null && row.sample_uid !== undefined ? `uid ${row.sample_uid}` : "",
          row.sample_purpose || "",
          row.sample_execution_id ? `执行 ${row.sample_execution_id}` : "",
        ].filter(Boolean);
        return parts.length ? <Typography.Text type="secondary" style={{ fontSize: 12 }}>{parts.join(" · ")}</Typography.Text> : "-";
      },
    },
    {
      title: "操作",
      key: "action",
      width: 110,
      fixed: "right",
      render: (_, row) => {
        const spec = row.name || row.module || "";
        if (isInstalledEvent(row)) {
          return (
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              当前包层已安装
            </Typography.Text>
          );
        }
        return (
          <AdminGate isAdmin={isAdmin}>
            <Button
              size="small"
              type="link"
              icon={<PlusOutlined />}
              disabled={!isAdmin || !spec}
              onClick={() => openInstall({ selections: [{ name: spec }] })}
            >
              加入安装
            </Button>
          </AdminGate>
        );
      },
    },
  ];

  const jobColumns: ColumnsType<SandboxPackageJob> = [
    {
      title: "任务 ID",
      dataIndex: "id",
      width: 150,
      render: (id: string) => (
        <Tooltip title={id}>
          <Typography.Text code>{id.length > 12 ? id.slice(0, 8) + "…" : id}</Typography.Text>
        </Tooltip>
      ),
    },
    {
      title: "类型",
      dataIndex: "kind",
      width: 90,
      render: (kind?: string) => <Tag color={kind === "install" ? "geekblue" : "cyan"}>{JOB_KIND_LABEL[kind ?? ""] ?? kind ?? "-"}</Tag>,
    },
    { title: "状态", dataIndex: "status", width: 100, render: (status?: string) => statusTag(status) },
    { title: "阶段", dataIndex: "stage", width: 150, ellipsis: true, render: (v?: string) => v || "-" },
    {
      title: "依赖 spec",
      dataIndex: "specs",
      ellipsis: true,
      render: (specs?: string[]) =>
        specs && specs.length ? (
          <Space wrap size={4}>
            {specs.slice(0, 3).map((spec) => (
              <Tag key={spec}>{spec}</Tag>
            ))}
            {specs.length > 3 ? <Tag>+{specs.length - 3}</Tag> : null}
          </Space>
        ) : (
          "-"
        ),
    },
    { title: "创建人", dataIndex: "created_by", width: 120, ellipsis: true, render: (v?: string) => v || "-" },
    { title: "创建时间", dataIndex: "created_at", width: 170, render: (v?: string | null) => formatTime(v) },
    {
      title: "操作",
      key: "action",
      width: 180,
      fixed: "right",
      render: (_, row) => (
        <Space size={0} wrap>
          <Button size="small" type="link" icon={<SearchOutlined />} onClick={() => void openJobDetail(row)}>
            日志
          </Button>
          <AdminGate isAdmin={isAdmin}>
            <Popconfirm
              title="回滚到该构建？"
              description="将把该历史包层重新激活为全局包层（新 lease 生效，旧 lease 保持原挂载）。"
              okText="确认回滚"
              cancelText="返回"
              okButtonProps={{ danger: true }}
              disabled={!isAdmin || row.status !== "published" || rollbackBusyId === row.id}
              onConfirm={() => rollback(row)}
            >
              <Button
                size="small"
                type="link"
                danger
                icon={<RollbackOutlined />}
                disabled={!isAdmin || row.status !== "published"}
                loading={rollbackBusyId === row.id}
              >
                回滚
              </Button>
            </Popconfirm>
          </AdminGate>
        </Space>
      ),
    },
  ];

  const unavailable = viewError?.unavailable ?? false;

  return (
    <div>
      <Space wrap style={{ marginBottom: 16 }}>
        <Button icon={<ReloadOutlined />} loading={loading} onClick={refresh}>
          刷新
        </Button>
        <AdminGate isAdmin={isAdmin}>
          <Button type="primary" icon={<CloudDownloadOutlined />} disabled={!isAdmin} onClick={openResolve}>
            解析依赖
          </Button>
        </AdminGate>
        <AdminGate isAdmin={isAdmin}>
          <Button icon={<PlusOutlined />} disabled={!isAdmin} onClick={() => openInstall()}>
            安装依赖
          </Button>
        </AdminGate>
      </Space>

      {viewError && !unavailable && (
        <Alert
          type="error"
          showIcon
          style={{ marginBottom: 16 }}
          message="加载包层失败"
          description={viewError.message}
          action={<Button size="small" onClick={refresh}>重试</Button>}
        />
      )}

      {unavailable && (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 16 }}
          message="依赖管理功能未启用"
          description={
            "app-sandbox 尚未上线包层/依赖解析接口（/internal/admin/packages*），本页暂无可展示数据；" +
            "接口上线后解析、安装、回滚会自动可用。" +
            (viewError ? `（当前：${viewError.message}）` : "")
          }
          action={<Button size="small" onClick={refresh}>重试</Button>}
        />
      )}

      <Spin spinning={loading}>
        <ActiveLayerCard view={view} />

        <Card
          size="small"
          title="已安装包"
          style={{ marginTop: 16 }}
          extra={
            <Input
              allowClear
              size="small"
              prefix={<SearchOutlined />}
              placeholder="搜索包名"
              value={pkgSearch}
              onChange={(e) => setPkgSearch(e.target.value)}
              style={{ width: 200 }}
            />
          }
        >
          <Table<SandboxInstalledPackage>
            size="small"
            rowKey="name"
            columns={installedColumns}
            dataSource={filteredPackages}
            pagination={{ pageSize: 10, showSizeChanger: false, showTotal: (t) => `共 ${t} 个包` }}
            locale={{ emptyText: unavailable ? "功能未启用，暂无包清单" : "暂无已安装包" }}
          />
        </Card>

        <Card
          size="small"
          title="缺失依赖统计"
          style={{ marginTop: 16 }}
          extra={
            <Space>
              <Select
                size="small"
                value={eventSource}
                onChange={setEventSource}
                style={{ width: 150 }}
                options={[
                  { value: "", label: "全部来源" },
                  { value: "blocked_install", label: "被拦截安装" },
                  { value: "import_error", label: "导入缺失" },
                ]}
              />
              <Button size="small" icon={<ReloadOutlined />} onClick={refresh} />
            </Space>
          }
        >
          <Typography.Paragraph type="secondary" style={{ marginBottom: 12 }}>
            沙箱内 pip/ensurepip 安装尝试会被拦截，执行 stderr 的 ModuleNotFoundError 会被归并计数；
            按出现次数排序，可一键加入安装列表交给管理员确认。列表是历史累计事件：当前包层已包含的依赖会标记
            <Tag color="green" style={{ marginInline: 4 }}>已安装</Tag>
            且不再提供「加入安装」。
          </Typography.Paragraph>
          {eventsError && <Alert type="error" showIcon message={eventsError} style={{ marginBottom: 12 }} />}
          <Table<SandboxPackageEvent>
            size="small"
            rowKey={(row) => `${row.name ?? ""}|${row.module ?? ""}|${row.source ?? ""}`}
            columns={eventColumns}
            dataSource={events}
            pagination={{ pageSize: 10, showSizeChanger: false, showTotal: (t) => `共 ${t} 条` }}
            locale={{ emptyText: "暂无缺失依赖记录" }}
          />
        </Card>

        <Card
          size="small"
          title="历史任务"
          style={{ marginTop: 16 }}
          extra={
            <Button size="small" icon={<HistoryOutlined />} onClick={refresh}>
              刷新
            </Button>
          }
        >
          {jobsError && <Alert type="error" showIcon message={jobsError} style={{ marginBottom: 12 }} />}
          <Table<SandboxPackageJob>
            size="small"
            rowKey="id"
            columns={jobColumns}
            dataSource={jobs}
            scroll={{ x: 1300 }}
            pagination={{ pageSize: 10, showSizeChanger: false, showTotal: (t) => `共 ${t} 条` }}
            locale={{ emptyText: unavailable ? "功能未启用，暂无历史任务" : "暂无解析/安装任务" }}
          />
        </Card>
      </Spin>

      {/* 解析预览 */}
      <Modal
        open={resolveOpen}
        title="解析依赖（dry-run）"
        width={860}
        okText="开始解析"
        cancelText="关闭"
        okButtonProps={{ disabled: !isAdmin, loading: resolveBusy }}
        cancelButtonProps={{ disabled: resolveBusy }}
        onOk={() => void runResolve()}
        onCancel={() => {
          if (!resolveBusy) setResolveOpen(false);
        }}
        maskClosable={!resolveBusy}
        footer={(_, { OkBtn, CancelBtn }) => (
          <>
            <CancelBtn />
            {resolveTree ? (
              <Button type="primary" disabled={!isAdmin} onClick={installFromResolve}>
                安装这些依赖
              </Button>
            ) : null}
            <OkBtn />
          </>
        )}
      >
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 12 }}
          message="搜索并选择要解析的依赖；只接受包名与版本约束，不支持 shell 命令"
          description="依赖树、冲突与体积由 app-sandbox 后端解析；搜索索引不可用时可使用「手动输入 spec」兜底。"
        />
        <PackagePicker
          key={resolveOpen ? "resolve-open" : "resolve-closed"}
          value={resolveSelections}
          onChange={setResolveSelections}
          manualSpecs={resolveManualSpecs}
          onManualSpecsChange={setResolveManualSpecs}
          disabled={resolveBusy}
        />
        <Space style={{ marginTop: 12 }}>
          <span style={{ fontWeight: 600 }}>Python 版本</span>
          <Input
            value={resolvePython}
            onChange={(e) => setResolvePython(e.target.value)}
            style={{ width: 120 }}
            placeholder="3.12"
            disabled={resolveBusy}
          />
          <Typography.Text type="secondary">留空使用控制层默认版本</Typography.Text>
        </Space>

        <JobProgress job={resolveJob} error={resolveError} title="解析" />

        {resolveTree && (
          <div style={{ marginTop: 16 }}>
            <Space wrap size={16} style={{ marginBottom: 8 }}>
              <Statistic title="依赖数量" value={resolveTree.packages?.length ?? 0} suffix="个" />
              <Statistic title="总体积" value={formatSize(resolveTree.total_size_bytes ?? 0)} />
              <Statistic title="Python" value={resolveTree.python || resolvePython || "-"} />
            </Space>
            {resolveTree.conflicts && resolveTree.conflicts.length > 0 ? (
              <Alert
                type="warning"
                showIcon
                style={{ marginBottom: 12 }}
                message="检测到依赖冲突"
                description={
                  <ul style={{ margin: 0, paddingLeft: 18 }}>
                    {resolveTree.conflicts.map((conflict) => (
                      <li key={conflict}>{conflict}</li>
                    ))}
                  </ul>
                }
              />
            ) : (
              <Alert type="success" showIcon message="未检测到依赖冲突" style={{ marginBottom: 12 }} />
            )}
            <Table
              size="small"
              rowKey={(row: { name: string; version?: string }) => `${row.name}@${row.version ?? ""}`}
              dataSource={resolveTree.packages ?? []}
              pagination={false}
              scroll={{ y: 260 }}
              columns={[
                { title: "包名", dataIndex: "name" },
                { title: "版本", dataIndex: "version", width: 150, render: (v?: string) => v || "-" },
                { title: "体积", dataIndex: "size_bytes", width: 110, align: "right" as const, render: (v?: number) => formatSize(v ?? 0) },
              ]}
            />
          </div>
        )}
      </Modal>

      {/* 安装（轮询进度 + 构建日志） */}
      <Modal
        open={installOpen}
        title="安装依赖（构建新包层）"
        width={860}
        cancelText="关闭"
        cancelButtonProps={{ disabled: installBusy }}
        onCancel={closeInstall}
        maskClosable={!installBusy}
        footer={(_, { CancelBtn }) => (
          <>
            <CancelBtn />
            {!installBusy && installJob?.status === "published" ? (
              <Button type="primary" onClick={closeInstall}>
                完成
              </Button>
            ) : installSpecsPreview.length === 0 ? (
              <Button type="primary" disabled>
                开始安装
              </Button>
            ) : (
              <Popconfirm
                title={"确认安装 " + installSpecsPreview.length + " 个依赖？"}
                description={
                  <span style={{ display: "inline-block", maxWidth: 360, wordBreak: "break-all" }}>
                    {installSpecsPreview.slice(0, 6).join("、")}
                    {installSpecsPreview.length > 6 ? " 等" : ""}
                  </span>
                }
                okText="确认安装"
                cancelText="返回"
                disabled={!isAdmin || installBusy}
                onConfirm={() => void runInstall()}
              >
                <Button type="primary" disabled={!isAdmin} loading={installBusy}>
                  开始安装
                </Button>
              </Popconfirm>
            )}
          </>
        )}
      >
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 12 }}
          message="将构建新的全局包层并立即生效"
          description="新包层会先继承当前已安装依赖，再增量安装本次所选包（不会丢失已有包）。新 lease 挂载新包层；已在运行/空闲的旧 lease 保持原挂载。构建失败不会影响当前生效包层。"
        />
        <PackagePicker
          key={installOpen ? "install-open" : "install-closed"}
          value={installSelections}
          onChange={setInstallSelections}
          manualSpecs={installManualSpecs}
          onManualSpecsChange={setInstallManualSpecs}
          disabled={installBusy}
        />
        {installSpecsPreview.length > 0 ? (
          <Alert
            type="info"
            showIcon
            style={{ marginTop: 12 }}
            message={
              "将安装 " +
              installSpecsPreview.length +
              " 个依赖：" +
              installSpecsPreview.slice(0, 5).join("、") +
              (installSpecsPreview.length > 5 ? " 等" : "")
            }
            description={
              <Space wrap size={4}>
                {installSpecsPreview.map((spec) => (
                  <Tag key={spec}>{spec}</Tag>
                ))}
              </Space>
            }
          />
        ) : null}
        <div style={{ fontWeight: 600, margin: "12px 0 6px" }}>备注（可选，仅后台审计）</div>
        <Input
          value={installNote}
          onChange={(e) => setInstallNote(e.target.value)}
          placeholder="例如：analysis stack for 数据分析"
          disabled={installBusy}
        />
        <JobProgress job={installJob} error={installError} title="安装" />
      </Modal>

      {/* 任务详情 / 日志 */}
      <Drawer
        open={jobDetailOpen}
        onClose={() => setJobDetailOpen(false)}
        width={760}
        title={
          <Space>
            <span>任务详情</span>
            {jobDetail ? <Tag>{JOB_KIND_LABEL[jobDetail.kind ?? ""] ?? jobDetail.kind ?? "-"}</Tag> : null}
            {jobDetail ? statusTag(jobDetail.status) : null}
          </Space>
        }
      >
        {jobDetailError ? (
          <Alert type="error" showIcon message={jobDetailError} />
        ) : !jobDetail ? (
          <Spin />
        ) : (
          <>
            <Descriptions size="small" bordered column={2} style={{ marginBottom: 16 }}>
              <Descriptions.Item label="任务 ID" span={2}>
                <Typography.Text code>{jobDetail.id}</Typography.Text>
              </Descriptions.Item>
              <Descriptions.Item label="状态">{statusTag(jobDetail.status)}</Descriptions.Item>
              <Descriptions.Item label="阶段">{jobDetail.stage || "-"}</Descriptions.Item>
              <Descriptions.Item label="创建人">{jobDetail.created_by || "-"}</Descriptions.Item>
              <Descriptions.Item label="Python">{jobDetail.python_version || "-"}</Descriptions.Item>
              <Descriptions.Item label="创建时间">{formatTime(jobDetail.created_at)}</Descriptions.Item>
              <Descriptions.Item label="完成时间">{formatTime(jobDetail.finished_at)}</Descriptions.Item>
              <Descriptions.Item label="包层路径" span={2}>
                <Typography.Text code>{jobDetail.volume_subpath || "-"}</Typography.Text>
              </Descriptions.Item>
              <Descriptions.Item label="依赖 spec" span={2}>
                {(jobDetail.specs ?? []).length ? (
                  <Space wrap size={4}>
                    {(jobDetail.specs ?? []).map((spec) => (
                      <Tag key={spec}>{spec}</Tag>
                    ))}
                  </Space>
                ) : (
                  "-"
                )}
              </Descriptions.Item>
            </Descriptions>
            {jobDetail.error ? <Alert type="error" showIcon message={jobDetail.error} style={{ marginBottom: 16 }} /> : null}
            {jobDetail.resolved && (
              <>
                <div style={{ fontWeight: 600, marginBottom: 8 }}>解析结果</div>
                <Space wrap size={16} style={{ marginBottom: 8 }}>
                  <Statistic title="依赖数量" value={jobDetail.resolved.packages?.length ?? 0} suffix="个" />
                  <Statistic title="总体积" value={formatSize(jobDetail.resolved.total_size_bytes ?? 0)} />
                  <Statistic title="Python" value={jobDetail.resolved.python || "-"} />
                </Space>
                {(jobDetail.resolved.conflicts ?? []).length > 0 ? (
                  <Alert
                    type="warning"
                    showIcon
                    style={{ marginBottom: 12 }}
                    message="依赖冲突"
                    description={(jobDetail.resolved.conflicts ?? []).join("；")}
                  />
                ) : null}
                <Table
                  size="small"
                  rowKey={(row: { name: string; version?: string }) => `${row.name}@${row.version ?? ""}`}
                  dataSource={jobDetail.resolved.packages ?? []}
                  pagination={false}
                  scroll={{ y: 220 }}
                  columns={[
                    { title: "包名", dataIndex: "name" },
                    { title: "版本", dataIndex: "version", width: 140, render: (v?: string) => v || "-" },
                    { title: "体积", dataIndex: "size_bytes", width: 110, align: "right" as const, render: (v?: number) => formatSize(v ?? 0) },
                  ]}
                />
              </>
            )}
            <div style={{ margin: "16px 0 8px" }}>
              <PackageLogView
                log={jobDetail.log}
                status={jobDetail.status}
                stage={jobDetail.stage}
                jobId={jobDetail.id}
                createdAt={jobDetail.created_at}
                startedAt={jobDetail.started_at}
                finishedAt={jobDetail.finished_at}
              />
            </div>
            {isAdmin && jobDetail.status === "published" ? (
              <Popconfirm
                title="回滚到该构建？"
                description="将该历史包层重新激活；失败任务不可回滚。"
                okText="确认回滚"
                cancelText="返回"
                okButtonProps={{ danger: true }}
                onConfirm={() => rollback(jobDetail)}
              >
                <Button danger icon={<RollbackOutlined />} loading={rollbackBusyId === jobDetail.id} style={{ marginTop: 16 }}>
                  回滚到该构建
                </Button>
              </Popconfirm>
            ) : null}
          </>
        )}
      </Drawer>
    </div>
  );
}