// 沙箱「存储管理」Tab（smart sandbox，docs/smart-sandbox.md §4/§5）。
//
// 页面消费 app-admin 代理的 /api/sandbox/storage*：
//   · 工作区：每 uid 用量 / 最后访问 / 过期时间，按 uid 清空（admin）；
//   · 产物：汇总 + 明细，按 uid 或 before 条件清理（admin）；
//   · 保留与配额策略：TTL、按会员档位的配额、孤儿对账开关（只读说明）。
// 所有清空/清理都有二次确认；viewer 只读（后端 403 兜底）。后台不提供产物下载。

import { useCallback, useEffect, useState } from "react";
import {
  Alert,
  App as AntApp,
  Button,
  Card,
  Col,
  DatePicker,
  Descriptions,
  Empty,
  Input,
  Modal,
  Popconfirm,
  Row,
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
  ClearOutlined,
  DeleteOutlined,
  ReloadOutlined,
  SearchOutlined,
} from "@ant-design/icons";
import type { ColumnsType } from "antd/es/table";
import dayjs, { type Dayjs } from "dayjs";
import {
  sandboxApi,
  type SandboxArtifactSort,
  type SandboxStorageArtifact,
  type SandboxStorageOverview,
  type SandboxUid,
  type SandboxWorkspaceItem,
  type SandboxWorkspaceSort,
} from "../../api/sandbox";
import { formatSize, formatTime } from "../../components/format";
import { AdminGate, errText, formatSeconds } from "./common";

const TIER_LABEL: Record<string, string> = { free: "免费", vip: "VIP", svip: "SVIP" };

const WORKSPACE_STATE: Record<string, { label: string; color: string }> = {
  active: { label: "活跃", color: "green" },
  cleanup_pending: { label: "待清理", color: "orange" },
  empty: { label: "空", color: "default" },
  failed: { label: "失败", color: "red" },
};

const WORKSPACE_SORT_OPTIONS = [
  { value: "used_bytes", label: "按用量（降序）" },
  { value: "last_access_at", label: "按最近访问（LRU 优先）" },
  { value: "expires_at", label: "按过期时间（升序）" },
];

const ARTIFACT_SORT_OPTIONS = [
  { value: "created_at", label: "按创建时间（降序）" },
  { value: "size_bytes", label: "按体积（降序）" },
  { value: "expires_at", label: "按过期时间（升序）" },
];

function workspaceStateTag(state?: string) {
  const meta = state ? WORKSPACE_STATE[state] : undefined;
  return <Tag color={meta?.color ?? "default"}>{meta?.label ?? state ?? "-"}</Tag>;
}

function expiresTag(value: string | null | undefined) {
  if (!value) return <Typography.Text type="secondary">不过期</Typography.Text>;
  const expired = dayjs(value).isBefore(dayjs());
  return expired ? <Tag color="red">已过期</Tag> : <span>{formatTime(value)}</span>;
}

/** 每档位数值（配额/保留期）渲染为一行 "免费 X · VIP Y · SVIP Z"。 */
function tierRow(values: Record<string, number | undefined> | undefined, format: (n: number) => string) {
  if (!values) return <Typography.Text type="secondary">未配置</Typography.Text>;
  const tiers = ["free", "vip", "svip"];
  return (
    <Space wrap size={8}>
      {tiers.map((tier) => (
        <Tag key={tier} color="blue">
          {TIER_LABEL[tier] ?? tier}：{values[tier] === undefined ? "-" : format(values[tier] ?? 0)}
        </Tag>
      ))}
    </Space>
  );
}

/** 工作区 + 产物汇总卡片。 */
function OverviewCards({ overview }: { overview: SandboxStorageOverview }) {
  const workspaces = overview.workspaces;
  const artifacts = overview.artifacts;
  return (
    <Row gutter={[16, 16]}>
      <Col xs={24} md={8}>
        <Card size="small" title="工作区">
          <Statistic title="用量合计" value={formatSize(workspaces?.used_bytes ?? 0)} />
          <Space wrap size={4} style={{ marginTop: 12 }}>
            <Tag color="blue">{workspaces?.count ?? 0} 个 uid</Tag>
            <Tag color="orange">临期 {workspaces?.expiring_soon ?? 0}</Tag>
            <Tag color="volcano">待清理 {workspaces?.cleanup_pending ?? 0}</Tag>
            <Tag>固定 {workspaces?.pinned ?? 0}</Tag>
          </Space>
        </Card>
      </Col>
      <Col xs={24} md={8}>
        <Card size="small" title="产物">
          <Statistic title="用量合计" value={formatSize(artifacts?.used_bytes ?? 0)} />
          <Space wrap size={4} style={{ marginTop: 12 }}>
            <Tag color="blue">{artifacts?.count ?? 0} 个对象</Tag>
            <Tag color="orange">临期 {artifacts?.expiring_soon ?? 0}</Tag>
            <Tag>固定 {artifacts?.pinned ?? 0}</Tag>
          </Space>
        </Card>
      </Col>
      <Col xs={24} md={8}>
        <Card size="small" title="策略状态">
          <Descriptions size="small" column={1}>
            <Descriptions.Item label="工作区后端">{overview.config?.backend || "-"}</Descriptions.Item>
            <Descriptions.Item label="工作区开关">
              {overview.config?.workspace_enabled === false ? <Tag color="orange">未启用</Tag> : <Tag color="green">启用</Tag>}
            </Descriptions.Item>
            <Descriptions.Item label="工作区巡检">
              {formatSeconds(overview.config?.sweep_interval_seconds)}
            </Descriptions.Item>
            <Descriptions.Item label="产物巡检">
              {formatSeconds(overview.config?.artifact_sweep_interval_seconds)}
            </Descriptions.Item>
            <Descriptions.Item label="孤儿对账">
              {overview.config?.orphan_dry_run === false ? "已启用（会实际删除孤儿对象）" : "dry-run（只报告）"}
            </Descriptions.Item>
          </Descriptions>
        </Card>
      </Col>
    </Row>
  );
}

/** 保留/配额策略说明（只读，来自控制层 storage/overview）。 */
function RetentionCard({ overview }: { overview: SandboxStorageOverview }) {
  const ttl = overview.ttl;
  const artifactTTL = ttl?.artifacts_by_tier as Record<string, number | undefined> | undefined;
  return (
    <Card size="small" title="保留与配额策略（只读）" style={{ marginTop: 16 }}>
      <Descriptions size="small" bordered column={2}>
        <Descriptions.Item label="工作区 TTL">
          空闲 {formatSeconds(ttl?.workspace_seconds)} 后由 sweeper 回收（卷保留、文件清理）
        </Descriptions.Item>
        <Descriptions.Item label="工作区配额">
          {tierRow(overview.workspace_quota_by_tier as Record<string, number | undefined> | undefined, formatSize)}
        </Descriptions.Item>
        <Descriptions.Item label="产物 TTL">
          {tierRow(artifactTTL, formatSeconds)}
        </Descriptions.Item>
        <Descriptions.Item label="产物配额">
          {tierRow(overview.artifact_quota_by_tier as Record<string, number | undefined> | undefined, formatSize)}
        </Descriptions.Item>
      </Descriptions>
      <Typography.Paragraph type="secondary" style={{ marginTop: 12, marginBottom: 0 }}>
        工作区按 uid 持久化（命名卷 sandbox-ws-{"{uid}"}），跨 lease 保留；超过 TTL 或配额按 LRU 回收。
        产物落在对象存储，按会员档位设置 TTL 与配额；「保存到云盘」后可提前回收。
        管理员可在此清空单个工作区或按条件清理产物（清理不可撤销，操作会写入后台审计与控制层审计）。
      </Typography.Paragraph>
    </Card>
  );
}

export default function StorageTab({ isAdmin }: { isAdmin: boolean }) {
  const { message } = AntApp.useApp();
  const [overview, setOverview] = useState<SandboxStorageOverview | null>(null);
  const [overviewError, setOverviewError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [reloadToken, setReloadToken] = useState(0);

  // 工作区
  const [workspaces, setWorkspaces] = useState<SandboxWorkspaceItem[]>([]);
  const [wsTotal, setWsTotal] = useState(0);
  const [wsError, setWsError] = useState<string | null>(null);
  const [wsLoading, setWsLoading] = useState(false);
  const [wsSort, setWsSort] = useState<SandboxWorkspaceSort>("used_bytes");
  const [wsState, setWsState] = useState("");
  const [wsLimit, setWsLimit] = useState(50);
  const [purgeUid, setPurgeUid] = useState<string | null>(null);

  // 产物
  const [artifacts, setArtifacts] = useState<SandboxStorageArtifact[]>([]);
  const [artifactSummary, setArtifactSummary] = useState<{
    count?: number;
    used_bytes?: number;
    pinned?: number;
    expiring_soon?: number;
  }>({});
  const [artTotal, setArtTotal] = useState(0);
  const [artError, setArtError] = useState<string | null>(null);
  const [artLoading, setArtLoading] = useState(false);
  const [artUid, setArtUid] = useState("");
  const [artSort, setArtSort] = useState<SandboxArtifactSort>("created_at");
  const [artLimit, setArtLimit] = useState(50);
  const [purgeRowUid, setPurgeRowUid] = useState<string | null>(null);

  // 条件清理产物
  const [purgeOpen, setPurgeOpen] = useState(false);
  const [purgeUidInput, setPurgeUidInput] = useState("");
  const [purgeBefore, setPurgeBefore] = useState<Dayjs | null>(null);
  const [purgeReason, setPurgeReason] = useState("");
  const [purgeBusy, setPurgeBusy] = useState(false);
  const [purgeError, setPurgeError] = useState<string | null>(null);

  const reload = () => setReloadToken((t) => t + 1);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    void sandboxApi
      .storageOverview()
      .then((data) => {
        if (cancelled) return;
        setOverview(data);
        setOverviewError(null);
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setOverview(null);
          setOverviewError(errText(err, "加载存储汇总失败"));
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [reloadToken]);

  useEffect(() => {
    let cancelled = false;
    setWsLoading(true);
    void sandboxApi
      .storageWorkspaces({ limit: wsLimit, sort: wsSort, state: wsState || undefined })
      .then((data) => {
        if (cancelled) return;
        setWorkspaces(data.items ?? []);
        setWsTotal(data.total ?? data.items?.length ?? 0);
        setWsError(null);
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setWorkspaces([]);
          setWsError(errText(err, "加载工作区失败"));
        }
      })
      .finally(() => {
        if (!cancelled) setWsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [wsLimit, wsSort, wsState, reloadToken]);

  useEffect(() => {
    let cancelled = false;
    setArtLoading(true);
    void sandboxApi
      .storageArtifacts({ limit: artLimit, sort: artSort, uid: artUid.trim() || undefined })
      .then((data) => {
        if (cancelled) return;
        setArtifacts(data.items ?? []);
        setArtifactSummary(data.summary ?? {});
        setArtTotal(data.total ?? data.items?.length ?? 0);
        setArtError(null);
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setArtifacts([]);
          setArtError(errText(err, "加载产物失败"));
        }
      })
      .finally(() => {
        if (!cancelled) setArtLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [artLimit, artSort, artUid, reloadToken]);

  const purgeWorkspace = useCallback(
    async (uid: SandboxUid) => {
      setPurgeUid(String(uid));
      try {
        await sandboxApi.purgeWorkspace(uid, "console purge");
        message.success(`已清空 uid ${uid} 的工作区`);
        reload();
      } catch (err) {
        message.error(errText(err, "清空工作区失败"));
      } finally {
        setPurgeUid(null);
      }
    },
    [message],
  );

  const purgeArtifactsForUid = useCallback(
    async (uid: SandboxUid) => {
      setPurgeRowUid(String(uid));
      try {
        const result = await sandboxApi.purgeArtifacts({ uid, reason: "console purge by uid" });
        message.success(`已清理 uid ${uid} 的 ${result?.deleted ?? 0} 个产物`);
        reload();
      } catch (err) {
        message.error(errText(err, "清理产物失败"));
      } finally {
        setPurgeRowUid(null);
      }
    },
    [message],
  );

  const runConditionalPurge = async () => {
    const uid = purgeUidInput.trim();
    const before = purgeBefore ? purgeBefore.toISOString() : "";
    if (!uid && !before) {
      message.warning("请至少指定 uid 或清理截止时间（禁止无条件清空全部产物）");
      return;
    }
    setPurgeBusy(true);
    setPurgeError(null);
    try {
      const result = await sandboxApi.purgeArtifacts({
        uid: uid || undefined,
        before: before || undefined,
        reason: purgeReason.trim() || undefined,
      });
      message.success(`已清理 ${result?.deleted ?? 0} 个产物`);
      setPurgeOpen(false);
      setPurgeUidInput("");
      setPurgeBefore(null);
      setPurgeReason("");
      reload();
    } catch (err) {
      setPurgeError(errText(err, "清理产物失败"));
    } finally {
      setPurgeBusy(false);
    }
  };

  const workspaceColumns: ColumnsType<SandboxWorkspaceItem> = [
    {
      title: "uid",
      dataIndex: "uid",
      width: 180,
      render: (uid: SandboxUid) => <Typography.Text code>{String(uid)}</Typography.Text>,
    },
    {
      title: "状态",
      dataIndex: "state",
      width: 100,
      render: (state?: string) => workspaceStateTag(state),
    },
    {
      title: "用量",
      dataIndex: "used_bytes",
      width: 110,
      align: "right",
      render: (v?: number) => formatSize(v ?? 0),
    },
    {
      title: "最后访问",
      dataIndex: "last_access_at",
      width: 170,
      render: (v?: string | null) => formatTime(v),
    },
    {
      title: "最后写入",
      dataIndex: "last_write_at",
      width: 170,
      render: (v?: string | null) => formatTime(v),
    },
    {
      title: "过期时间",
      dataIndex: "expires_at",
      width: 170,
      render: (v?: string | null) => expiresTag(v),
    },
    {
      title: "固定",
      dataIndex: "pinned",
      width: 80,
      render: (pinned?: boolean) => (pinned ? <Tag color="blue">固定</Tag> : "-"),
    },
    {
      title: "卷名",
      dataIndex: "volume_name",
      width: 170,
      ellipsis: true,
      render: (v?: string) => (v ? <Typography.Text code>{v}</Typography.Text> : "-"),
    },
    {
      title: "操作",
      key: "action",
      width: 130,
      fixed: "right",
      render: (_, row) => (
        <AdminGate isAdmin={isAdmin}>
          <Popconfirm
            title="清空该工作区？"
            description={`将删除 uid ${row.uid} 的持久化 /workspace 文件（命名卷保留），不可撤销。`}
            okText="确认清空"
            cancelText="返回"
            okButtonProps={{ danger: true }}
            disabled={!isAdmin}
            onConfirm={() => purgeWorkspace(row.uid)}
          >
            <Button
              size="small"
              type="link"
              danger
              icon={<DeleteOutlined />}
              disabled={!isAdmin}
              loading={purgeUid === String(row.uid)}
            >
              清空
            </Button>
          </Popconfirm>
        </AdminGate>
      ),
    },
  ];

  const artifactColumns: ColumnsType<SandboxStorageArtifact> = [
    { title: "名称", dataIndex: "name", ellipsis: true, render: (v?: string) => v || "-" },
    {
      title: "uid",
      dataIndex: "uid",
      width: 170,
      render: (uid?: SandboxUid) => (uid === undefined || uid === null ? "-" : <Typography.Text code>{String(uid)}</Typography.Text>),
    },
    {
      title: "体积",
      dataIndex: "size_bytes",
      width: 110,
      align: "right",
      render: (v?: number) => formatSize(v ?? 0),
    },
    {
      title: "类型",
      dataIndex: "content_type",
      width: 170,
      ellipsis: true,
      render: (v?: string) => v || "-",
    },
    {
      title: "执行",
      dataIndex: "execution_id",
      width: 140,
      ellipsis: true,
      render: (v?: string) =>
        v ? (
          <Tooltip title={v}>
            <Typography.Text code>{v.length > 10 ? v.slice(0, 8) + "…" : v}</Typography.Text>
          </Tooltip>
        ) : (
          "-"
        ),
    },
    { title: "创建时间", dataIndex: "created_at", width: 170, render: (v?: string | null) => formatTime(v) },
    { title: "过期时间", dataIndex: "expires_at", width: 170, render: (v?: string | null) => expiresTag(v) },
    {
      title: "固定",
      dataIndex: "pinned",
      width: 80,
      render: (pinned?: boolean) => (pinned ? <Tag color="blue">固定</Tag> : "-"),
    },
    {
      title: "操作",
      key: "action",
      width: 150,
      fixed: "right",
      render: (_, row) =>
        row.uid === undefined || row.uid === null ? (
          "-"
        ) : (
          <AdminGate isAdmin={isAdmin}>
            <Popconfirm
              title="清理该 uid 的产物？"
              description={`将删除 uid ${row.uid} 的全部可清理产物（固定对象由控制层保护），不可撤销。`}
              okText="确认清理"
              cancelText="返回"
              okButtonProps={{ danger: true }}
              disabled={!isAdmin}
              onConfirm={() => purgeArtifactsForUid(row.uid as SandboxUid)}
            >
              <Button
                size="small"
                type="link"
                danger
                icon={<ClearOutlined />}
                disabled={!isAdmin}
                loading={purgeRowUid === String(row.uid)}
              >
                清理该 uid
              </Button>
            </Popconfirm>
          </AdminGate>
        ),
    },
  ];

  const workspacesTab = (
    <div>
      <Space wrap style={{ marginBottom: 16 }}>
        <Select
          value={wsSort}
          onChange={setWsSort}
          style={{ width: 210 }}
          options={WORKSPACE_SORT_OPTIONS}
        />
        <Select
          value={wsState}
          onChange={setWsState}
          style={{ width: 150 }}
          options={[
            { value: "", label: "全部状态" },
            { value: "active", label: "活跃" },
            { value: "cleanup_pending", label: "待清理" },
            { value: "empty", label: "空" },
            { value: "failed", label: "失败" },
          ]}
        />
        <Select
          value={wsLimit}
          onChange={setWsLimit}
          style={{ width: 130 }}
          options={[20, 50, 100, 200].map((n) => ({ value: n, label: `${n} 条/页` }))}
        />
        <Button icon={<ReloadOutlined />} onClick={reload}>
          刷新
        </Button>
        {isAdmin ? (
          <Typography.Text type="secondary">清空操作会删除该 uid 的工作区文件，请确认后执行</Typography.Text>
        ) : (
          <Typography.Text type="secondary">viewer 只读：清空按钮已禁用</Typography.Text>
        )}
      </Space>
      {wsError && <Alert type="error" showIcon message={wsError} style={{ marginBottom: 16 }} />}
      <Table<SandboxWorkspaceItem>
        size="small"
        rowKey={(row) => String(row.uid)}
        columns={workspaceColumns}
        dataSource={workspaces}
        loading={wsLoading}
        scroll={{ x: 1400 }}
        locale={{ emptyText: "暂无工作区记录（尚未有 uid 写入 /workspace）" }}
        pagination={false}
        footer={() => (
          <Typography.Text type="secondary">
            共 {wsTotal} 个 uid，按当前排序最多展示 {wsLimit} 条（控制层按 limit 返回，无服务端分页）
          </Typography.Text>
        )}
      />
    </div>
  );

  const artifactsTab = (
    <div>
      <Space wrap style={{ marginBottom: 16 }}>
        <Input
          allowClear
          prefix={<SearchOutlined />}
          placeholder="按 uid 过滤（可选）"
          value={artUid}
          onChange={(e) => setArtUid(e.target.value.replace(/[^0-9]/g, ""))}
          style={{ width: 200 }}
        />
        <Select
          value={artSort}
          onChange={setArtSort}
          style={{ width: 210 }}
          options={ARTIFACT_SORT_OPTIONS}
        />
        <Select
          value={artLimit}
          onChange={setArtLimit}
          style={{ width: 130 }}
          options={[20, 50, 100, 200].map((n) => ({ value: n, label: `${n} 条/页` }))}
        />
        <Button icon={<ReloadOutlined />} onClick={reload}>
          刷新
        </Button>
        <AdminGate isAdmin={isAdmin}>
          <Button type="primary" danger icon={<ClearOutlined />} disabled={!isAdmin} onClick={() => setPurgeOpen(true)}>
            按条件清理
          </Button>
        </AdminGate>
      </Space>
      <Space size={24} wrap style={{ marginBottom: 16 }}>
        <Statistic title="当前筛选对象数" value={artifactSummary.count ?? artTotal} suffix="个" />
        <Statistic title="当前筛选体积" value={formatSize(artifactSummary.used_bytes ?? 0)} />
        <Typography.Text type="secondary" style={{ maxWidth: 420 }}>
          产物对象存于 MinIO，后台只展示元数据，不提供下载；清理会同时删除对象与数据库行。
        </Typography.Text>
      </Space>
      {artError && <Alert type="error" showIcon message={artError} style={{ marginBottom: 16 }} />}
      <Table<SandboxStorageArtifact>
        size="small"
        rowKey={(row) => row.id || `${row.object_key ?? ""}|${row.name ?? ""}`}
        columns={artifactColumns}
        dataSource={artifacts}
        loading={artLoading}
        scroll={{ x: 1400 }}
        locale={{ emptyText: "暂无产物记录" }}
        pagination={false}
        footer={() => (
          <Typography.Text type="secondary">
            共 {artTotal} 个产物，按当前筛选/排序最多展示 {artLimit} 条（控制层按 limit 返回，无服务端分页）
          </Typography.Text>
        )}
      />
    </div>
  );

  return (
    <div>
      <Space wrap style={{ marginBottom: 16 }}>
        <Button icon={<ReloadOutlined />} loading={loading} onClick={reload}>
          刷新
        </Button>
        <Typography.Text type="secondary">
          工作区按 uid 持久化，产物按档位 TTL/配额回收；清理操作需要 admin。
        </Typography.Text>
      </Space>

      {overviewError && (
        <Alert
          type="error"
          showIcon
          style={{ marginBottom: 16 }}
          message="加载存储汇总失败"
          description={overviewError}
          action={<Button size="small" onClick={reload}>重试</Button>}
        />
      )}

      <Spin spinning={loading}>
        {overview ? (
          <>
            <OverviewCards overview={overview} />
            <RetentionCard overview={overview} />
          </>
        ) : overviewError ? (
          <Empty description="存储汇总不可用" />
        ) : null}
      </Spin>

      <Card size="small" style={{ marginTop: 16 }}>
        {workspacesTab}
      </Card>

      <Card size="small" title="产物统计与明细" style={{ marginTop: 16 }}>
        {artifactsTab}
      </Card>

      {/* 条件清理产物（uid / before 至少一个） */}
      <Modal
        open={purgeOpen}
        title="按条件清理产物"
        okText="确认清理"
        cancelText="返回"
        okButtonProps={{ danger: true, loading: purgeBusy, disabled: !isAdmin }}
        cancelButtonProps={{ disabled: purgeBusy }}
        onOk={() => void runConditionalPurge()}
        onCancel={() => {
          if (!purgeBusy) setPurgeOpen(false);
        }}
      >
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 12 }}
          message="清理不可撤销，必须指定 uid 或截止时间"
          description="至少填写一项，禁止无条件清空全部产物；固定（pinned）对象由控制层保护。"
        />
        <div style={{ fontWeight: 600, marginBottom: 6 }}>uid（可选）</div>
        <Input
          value={purgeUidInput}
          onChange={(e) => setPurgeUidInput(e.target.value.replace(/[^0-9]/g, ""))}
          placeholder="仅清理该用户的产物"
          disabled={purgeBusy}
        />
        <div style={{ fontWeight: 600, margin: "12px 0 6px" }}>清理截止时间（可选）</div>
        <DatePicker
          showTime
          value={purgeBefore}
          onChange={(value) => setPurgeBefore(value)}
          style={{ width: "100%" }}
          disabled={purgeBusy}
          placeholder="清理此时间之前创建的产物"
        />
        <div style={{ fontWeight: 600, margin: "12px 0 6px" }}>原因（可选，写入后台审计）</div>
        <Input
          value={purgeReason}
          onChange={(e) => setPurgeReason(e.target.value)}
          placeholder="例如：过期产物巡检"
          disabled={purgeBusy}
        />
        {purgeError && <Alert type="error" showIcon message={purgeError} style={{ marginTop: 12 }} />}
      </Modal>
    </div>
  );
}