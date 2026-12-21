import { useEffect, useMemo, useState } from "react";
import {
  Alert,
  App as AntApp,
  Button,
  Checkbox,
  Col,
  DatePicker,
  Descriptions,
  Form,
  Input,
  InputNumber,
  Modal,
  Popover,
  Row,
  Select,
  Space,
  Table,
  Tag,
  Tooltip,
  Typography,
} from "antd";
import type { Rule } from "antd/es/form";
import type { ColumnsType } from "antd/es/table";
import { CopyOutlined, PlusOutlined, ReloadOutlined } from "@ant-design/icons";
import dayjs, { type Dayjs } from "dayjs";
import {
  MCP_KNOWN_TOOLS,
  MCP_TOOL_GROUPS,
  mcpKeysApi,
  type McpCallerType,
  type McpKey,
  type McpKeyCreateBody,
  type McpKeyListParams,
  type McpKeyStatus,
  type McpKeyUpdateBody,
} from "../api/mcpKeys";
import { ApiError } from "../api/client";
import { useAuth } from "../auth";
import { formatTime } from "../components/format";

const MONO_FONT = "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace";
/** 绑定 UID 上限（正整数 int64 最大值），与后端校验保持一致。 */
const UID_MAX = "9223372036854775807";

const CALLER_TYPE_META: Record<McpCallerType, { label: string; color: string }> = {
  service: { label: "服务", color: "geekblue" },
  external: { label: "外部", color: "purple" },
  third_party: { label: "第三方服务", color: "cyan" },
};

const CALLER_TYPE_OPTIONS: { value: McpCallerType; label: string }[] = [
  { value: "service", label: "服务（service）" },
  { value: "external", label: "外部（external）" },
  { value: "third_party", label: "第三方服务（third_party）" },
];

const STATUS_META: Record<McpKeyStatus, { label: string; color: string }> = {
  active: { label: "启用中", color: "green" },
  disabled: { label: "已禁用", color: "orange" },
  revoked: { label: "已吊销", color: "red" },
};

const STATUS_FILTER_OPTIONS: { value: McpKeyStatus; label: string }[] = [
  { value: "active", label: "启用中" },
  { value: "disabled", label: "已禁用" },
  { value: "revoked", label: "已吊销" },
];

const TOOL_REQUIRED_RULES: Rule[] = [
  {
    validator: (_: unknown, value: string[] | undefined) =>
      value && value.length > 0 ? Promise.resolve() : Promise.reject(new Error("至少选择 1 个允许的工具")),
  },
];

const EXPIRY_HINT = "选填；留空表示永不过期。选择日期后可继续选择时分；新设置的过期时间必须晚于当前时间。";

function errorMessage(err: unknown, fallback: string): string {
  return err instanceof Error ? err.message : fallback;
}

/** 复制文本：优先 navigator.clipboard，非安全上下文 / 失败时回退 execCommand。 */
async function copyToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // 回退到 execCommand
    }
  }
  try {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.top = "-9999px";
    textarea.style.left = "-9999px";
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

/** 过去日期不可选（今天早于当前时刻的时间由表单校验拦截）。 */
function disabledPastDate(current: Dayjs): boolean {
  return current.isBefore(dayjs().startOf("day"));
}

/**
 * 过期时间校验：新设置的时间必须晚于当前时间；
 * 编辑时保持原有过期时间不变（即使已过期）时允许通过，便于只改名称 / 工具。
 */
function expiryRules(original: Dayjs | null): Rule[] {
  return [
    {
      validator: (_: unknown, value: Dayjs | null | undefined) => {
        if (!value) return Promise.resolve();
        if (original && value.isSame(original, "second")) return Promise.resolve();
        if (!value.isAfter(dayjs())) return Promise.reject(new Error("过期时间必须晚于当前时间"));
        return Promise.resolve();
      },
    },
  ];
}

/** 服务调用方：必填，小写字母 / 数字及 . _ -，以字母或数字开头，1..64 字符。 */
function validateServiceCallerName(_: unknown, value: string | undefined): Promise<void> {
  const v = (value ?? "").trim();
  if (!v) return Promise.reject(new Error("必须填写调用方服务名"));
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(v)) {
    return Promise.reject(new Error("仅小写字母、数字及 . _ -，以字母或数字开头，不超过 64 个字符"));
  }
  return Promise.resolve();
}

/** 外部调用方：必须绑定正整数 int64 UID（字符串提交，避免大整数精度丢失）。 */
function validateBoundUid(_: unknown, value: string | undefined): Promise<void> {
  const v = (value ?? "").trim();
  if (!v) return Promise.reject(new Error("外部调用方必须绑定用户 UID"));
  if (!/^[1-9]\d{0,18}$/.test(v)) return Promise.reject(new Error("UID 应为正整数"));
  if (v.length === 19 && v > UID_MAX) return Promise.reject(new Error("UID 超出 int64 范围"));
  return Promise.resolve();
}

function callerTypeText(value: McpCallerType): string {
  return `${CALLER_TYPE_META[value]?.label ?? value}（${value}）`;
}

interface ToolPickerProps {
  value?: string[];
  onChange?: (tools: string[]) => void;
}

/** 工具多选：按 board / note / quiz 分组，支持分组全选；保留编辑时已配置但不在已知清单内的工具。 */
function ToolPicker({ value, onChange }: ToolPickerProps) {
  const selected = useMemo(() => new Set(value ?? []), [value]);
  const extras = useMemo(
    () => (value ?? []).filter((tool) => !MCP_KNOWN_TOOLS.includes(tool)),
    [value],
  );
  const groups = useMemo(() => {
    const base = MCP_TOOL_GROUPS.map((group) => ({
      key: group.key,
      label: group.label,
      tools: [...group.tools],
    }));
    if (extras.length > 0) {
      base.push({ key: "other", label: "其他（当前已配置）", tools: extras });
    }
    return base;
  }, [extras]);

  const update = (next: string[]) => onChange?.(next);

  const toggleGroup = (tools: readonly string[], checked: boolean) => {
    const next = new Set(selected);
    for (const tool of tools) {
      if (checked) next.add(tool);
      else next.delete(tool);
    }
    update(Array.from(next));
  };

  const toggleTool = (tool: string, checked: boolean) => {
    const next = new Set(selected);
    if (checked) next.add(tool);
    else next.delete(tool);
    update(Array.from(next));
  };

  return (
    <div style={{ border: "1px solid #f0f0f0", borderRadius: 8, padding: "10px 12px" }}>
      {groups.map((group, index) => {
        const selectedInGroup = group.tools.filter((tool) => selected.has(tool));
        const allChecked = selectedInGroup.length === group.tools.length;
        const indeterminate = selectedInGroup.length > 0 && !allChecked;
        return (
          <div
            key={group.key}
            style={{
              paddingTop: index === 0 ? 0 : 10,
              marginTop: index === 0 ? 0 : 10,
              borderTop: index === 0 ? undefined : "1px solid #f5f5f5",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 8, flexWrap: "wrap" }}>
              <Typography.Text strong style={{ fontSize: 13 }}>
                {group.label}
              </Typography.Text>
              <Checkbox
                checked={allChecked}
                indeterminate={indeterminate}
                onChange={(e) => toggleGroup(group.tools, e.target.checked)}
              >
                <span style={{ fontSize: 12, color: "#6e6e73" }}>全选</span>
              </Checkbox>
            </div>
            <div style={{ display: "flex", flexWrap: "wrap", gap: "6px 16px" }}>
              {group.tools.map((tool) => (
                <Checkbox
                  key={tool}
                  checked={selected.has(tool)}
                  onChange={(e) => toggleTool(tool, e.target.checked)}
                >
                  <span style={{ fontFamily: MONO_FONT, fontSize: 12 }}>{tool}</span>
                </Checkbox>
              ))}
            </div>
          </div>
        );
      })}
    </div>
  );
}

const MAX_INLINE_TOOLS = 2;

/** 允许工具的紧凑展示：前两个直接显示，其余通过弹层查看全部。 */
function ToolTags({ tools }: { tools: string[] | null | undefined }) {
  const list = tools ?? [];
  if (list.length === 0) {
    return <Typography.Text type="secondary">未授权工具</Typography.Text>;
  }
  const inline = list.slice(0, MAX_INLINE_TOOLS);
  const rest = list.slice(MAX_INLINE_TOOLS);
  return (
    <Space size={4} wrap>
      {inline.map((tool) => (
        <Tag key={tool} style={{ marginInlineEnd: 0, fontFamily: MONO_FONT, fontSize: 12 }}>
          {tool}
        </Tag>
      ))}
      {rest.length > 0 ? (
        <Popover
          trigger="click"
          placement="bottomLeft"
          title={`允许工具（共 ${list.length} 个）`}
          content={
            <Space size={4} wrap style={{ maxWidth: 360 }}>
              {list.map((tool) => (
                <Tag key={tool} style={{ marginInlineEnd: 0, fontFamily: MONO_FONT, fontSize: 12 }}>
                  {tool}
                </Tag>
              ))}
            </Space>
          }
        >
          <Button
            type="link"
            size="small"
            style={{ paddingInline: 0 }}
            aria-label={`查看全部 ${list.length} 个允许工具`}
          >
            +{rest.length}
          </Button>
        </Popover>
      ) : null}
    </Space>
  );
}

interface CreateFormValues {
  name: string;
  callerType: McpCallerType;
  callerName?: string;
  boundUid?: string;
  allowedTools: string[];
  expiresAt?: Dayjs | null;
}

interface EditFormValues {
  name: string;
  allowedTools: string[];
  expiresAt?: Dayjs | null;
}

const CREATE_DEFAULTS: CreateFormValues = {
  name: "",
  callerType: "service",
  callerName: "",
  boundUid: "",
  allowedTools: [],
  expiresAt: null,
};

/** 一次性密钥结果：secret 仅保存在本状态中，关闭弹窗即丢弃，不写入列表状态或日志。 */
interface SecretResult {
  mode: "create" | "rotate";
  secret: string;
  key: McpKey;
  oldKey?: McpKey;
}

/** 轮换结果中旧密钥的失效说明（后端以旧密钥行的 status / expiresAt 表达宽限期）。 */
function oldKeyStatusText(oldKey: McpKey): string {
  if (oldKey.status === "revoked") return "已吊销";
  if (oldKey.status === "disabled") {
    return oldKey.expiresAt ? `已禁用（失效时间 ${formatTime(oldKey.expiresAt)}）` : "已禁用";
  }
  if (oldKey.expiresAt) {
    const when = formatTime(oldKey.expiresAt);
    return dayjs(oldKey.expiresAt).isAfter(dayjs()) ? `将于 ${when} 失效` : `已于 ${when} 失效`;
  }
  return "已失效";
}

export default function McpKeys() {
  const { me } = useAuth();
  const isAdmin = me?.role === "admin";
  const { message, modal } = AntApp.useApp();

  const [items, setItems] = useState<McpKey[]>([]);
  /** 已见过的工具名（含未知但符合命名规则的工具），用于筛选下拉在筛选后仍保留选项。 */
  const [observedTools, setObservedTools] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [reloadToken, setReloadToken] = useState(0);
  const [saving, setSaving] = useState(false);

  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);

  // 服务端筛选：调用方 / 状态 / 工具即时生效；关键字按回车或「查询」生效。
  const [fCallerType, setFCallerType] = useState<McpCallerType | undefined>(undefined);
  const [fStatus, setFStatus] = useState<McpKeyStatus | undefined>(undefined);
  const [fTool, setFTool] = useState<string | undefined>(undefined);
  const [fQ, setFQ] = useState("");
  const [applied, setApplied] = useState<McpKeyListParams>({});

  const [createOpen, setCreateOpen] = useState(false);
  const [editTarget, setEditTarget] = useState<McpKey | null>(null);
  const [rotateTarget, setRotateTarget] = useState<McpKey | null>(null);
  const [rotateGrace, setRotateGrace] = useState<number | null>(300);
  const [revokeTarget, setRevokeTarget] = useState<McpKey | null>(null);
  const [revokeReason, setRevokeReason] = useState("");
  const [secretResult, setSecretResult] = useState<SecretResult | null>(null);

  /** 展示后端 detail；404 / 409 说明行状态已变化，顺带刷新列表以纠正过期视图。 */
  const notifyError = (err: unknown, fallback: string) => {
    message.error(errorMessage(err, fallback));
    if (err instanceof ApiError && (err.status === 404 || err.status === 409)) {
      setReloadToken((t) => t + 1);
    }
  };

  const [createForm] = Form.useForm<CreateFormValues>();
  const [editForm] = Form.useForm<EditFormValues>();
  const watchedCallerType = Form.useWatch("callerType", createForm) as McpCallerType | undefined;
  const createCallerType = watchedCallerType ?? "service";
  const editOriginalExpiry = editTarget?.expiresAt ? dayjs(editTarget.expiresAt) : null;

  // 列表加载：viewer 与 admin 均可读取（GET）；筛选与刷新均以服务端结果为准。
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    mcpKeysApi
      .list(applied)
      .then((res) => {
        if (cancelled) return;
        const loaded = res.items ?? [];
        setItems(loaded);
        setObservedTools((prev) => {
          const seen = new Set(prev);
          let changed = false;
          for (const item of loaded) {
            for (const tool of item.allowedTools ?? []) {
              if (!seen.has(tool)) {
                seen.add(tool);
                changed = true;
              }
            }
          }
          return changed ? Array.from(seen) : prev;
        });
      })
      .catch((err: unknown) => {
        if (!cancelled) message.error(errorMessage(err, "加载 MCP API Key 列表失败"));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [applied, reloadToken, message]);

  /** 筛选选项：已知工具 + 已加载列表中见过的其他工具 + 当前已选筛选值。 */
  const filterToolOptions = useMemo(() => {
    const names = new Set<string>(MCP_KNOWN_TOOLS);
    for (const tool of observedTools) names.add(tool);
    if (fTool) names.add(fTool);
    return Array.from(names).map((tool) => ({ value: tool, label: tool }));
  }, [observedTools, fTool]);

  const applyFilters = (patch: Partial<McpKeyListParams>) => {
    setApplied((prev) => ({ ...prev, ...patch }));
    setPage(1);
  };

  const onCallerTypeChange = (value: McpCallerType | undefined) => {
    setFCallerType(value);
    applyFilters({ callerType: value, q: fQ.trim() || undefined });
  };

  const onStatusChange = (value: McpKeyStatus | undefined) => {
    setFStatus(value);
    applyFilters({ status: value, q: fQ.trim() || undefined });
  };

  const onToolChange = (value: string | undefined) => {
    setFTool(value);
    applyFilters({ tool: value, q: fQ.trim() || undefined });
  };

  const onKeywordChange = (value: string) => {
    setFQ(value);
    // 清空关键字时立即撤销已生效的关键字筛选，避免输入框为空但仍按旧关键字过滤。
    if (value === "" && applied.q) {
      setApplied((prev) => ({ ...prev, q: undefined }));
      setPage(1);
    }
  };

  const queryByKeyword = () => {
    applyFilters({ q: fQ.trim() || undefined });
  };

  const resetFilters = () => {
    setFCallerType(undefined);
    setFStatus(undefined);
    setFTool(undefined);
    setFQ("");
    setApplied({});
    setPage(1);
  };

  const hasActiveFilters = Boolean(applied.callerType || applied.status || applied.tool || applied.q);

  const openCreate = () => {
    createForm.resetFields();
    setCreateOpen(true);
  };

  const closeCreate = () => {
    setCreateOpen(false);
    createForm.resetFields();
  };

  const submitCreate = async () => {
    const values = await createForm.validateFields().catch(() => null);
    if (!values) return;
    const callerName = values.callerName?.trim() ?? "";
    const boundUid = values.boundUid?.trim() ?? "";
    const body: McpKeyCreateBody = {
      name: values.name.trim(),
      callerType: values.callerType,
      allowedTools: values.allowedTools ?? [],
    };
    if (callerName) body.callerName = callerName;
    if (values.callerType === "external" && boundUid) body.boundUid = boundUid;
    if (values.expiresAt) body.expiresAt = values.expiresAt.toISOString();
    setSaving(true);
    try {
      const res = await mcpKeysApi.create(body);
      setCreateOpen(false);
      createForm.resetFields();
      setPage(1);
      setReloadToken((t) => t + 1);
      setSecretResult({ mode: "create", secret: res.secret, key: res.key });
      message.success(`MCP API Key ${res.key.name} 已创建`);
    } catch (err) {
      message.error(errorMessage(err, "创建 MCP API Key 失败"));
    } finally {
      setSaving(false);
    }
  };

  const openEdit = (row: McpKey) => {
    editForm.resetFields();
    editForm.setFieldsValue({
      name: row.name,
      allowedTools: row.allowedTools ?? [],
      expiresAt: row.expiresAt ? dayjs(row.expiresAt) : null,
    });
    setEditTarget(row);
  };

  const closeEdit = () => {
    setEditTarget(null);
    editForm.resetFields();
  };

  const submitEdit = async () => {
    if (!editTarget) return;
    const values = await editForm.validateFields().catch(() => null);
    if (!values) return;
    const body: McpKeyUpdateBody = {
      name: values.name.trim(),
      allowedTools: values.allowedTools ?? [],
    };
    const original = editTarget.expiresAt ? dayjs(editTarget.expiresAt) : null;
    const next = values.expiresAt ?? null;
    if (!next) {
      // 原有过期时间被清空：显式传空字符串清除。
      if (original) body.expiresAt = "";
    } else if (!original || !next.isSame(original, "second")) {
      body.expiresAt = next.toISOString();
    }
    setSaving(true);
    try {
      await mcpKeysApi.update(editTarget.keyId, body);
      message.success(`密钥 ${editTarget.name} 的策略已更新`);
      closeEdit();
      setReloadToken((t) => t + 1);
    } catch (err) {
      notifyError(err, "更新密钥策略失败");
    } finally {
      setSaving(false);
    }
  };

  const openRotate = (row: McpKey) => {
    setRotateGrace(300);
    setRotateTarget(row);
  };

  const closeRotate = () => {
    setRotateTarget(null);
    setRotateGrace(300);
  };

  const submitRotate = async () => {
    if (!rotateTarget) return;
    if (rotateGrace === null || !Number.isFinite(rotateGrace) || rotateGrace < 0) {
      message.warning("宽限期必须为不小于 0 的整数秒");
      return;
    }
    const grace = Math.trunc(rotateGrace);
    setSaving(true);
    try {
      const res = await mcpKeysApi.rotate(rotateTarget.keyId, grace);
      setRotateTarget(null);
      setRotateGrace(300);
      setPage(1);
      setReloadToken((t) => t + 1);
      setSecretResult({ mode: "rotate", secret: res.secret, key: res.key, oldKey: res.oldKey });
      message.success(`MCP API Key ${res.key.name} 已轮换，请更新调用方配置`);
    } catch (err) {
      notifyError(err, "轮换密钥失败");
    } finally {
      setSaving(false);
    }
  };

  /** 禁用 / 启用：active 可禁用（可再启用），disabled 可启用；已吊销的密钥不提供入口。 */
  const toggleKeyStatus = (row: McpKey) => {
    const disabling = row.status === "active";
    modal.confirm({
      title: `${disabling ? "禁用" : "启用"} API Key · ${row.name}？`,
      content: disabling
        ? "禁用后使用该密钥的调用会在校验缓存过期后失效（默认最长约 15 秒），之后可重新启用。"
        : "启用后该密钥在校验缓存过期后恢复可用（默认约 15 秒）；已过期或已吊销的密钥不会因此恢复。",
      okText: disabling ? "确认禁用" : "确认启用",
      okButtonProps: { danger: disabling },
      cancelText: "取消",
      onOk: async () => {
        try {
          if (disabling) await mcpKeysApi.disable(row.keyId);
          else await mcpKeysApi.enable(row.keyId);
          message.success(`密钥 ${row.name} 已${disabling ? "禁用" : "启用"}`);
          setReloadToken((t) => t + 1);
        } catch (err) {
          notifyError(err, disabling ? "禁用密钥失败" : "启用密钥失败");
          throw err;
        }
      },
    });
  };

  const openRevoke = (row: McpKey) => {
    setRevokeReason("");
    setRevokeTarget(row);
  };

  const closeRevoke = () => {
    setRevokeTarget(null);
    setRevokeReason("");
  };

  const submitRevoke = async () => {
    if (!revokeTarget) return;
    const reason = revokeReason.trim();
    setSaving(true);
    try {
      await mcpKeysApi.revoke(revokeTarget.keyId, reason || undefined);
      message.success(`密钥 ${revokeTarget.name} 已吊销`);
      closeRevoke();
      setReloadToken((t) => t + 1);
    } catch (err) {
      notifyError(err, "吊销密钥失败");
    } finally {
      setSaving(false);
    }
  };

  const closeSecretResult = () => {
    setSecretResult(null);
  };

  const copySecret = async () => {
    if (!secretResult) return;
    const ok = await copyToClipboard(secretResult.secret);
    if (ok) message.success("密钥已复制到剪贴板");
    else message.error("复制失败，请手动选中密钥文本复制");
  };

  const columns: ColumnsType<McpKey> = [
    {
      title: "名称",
      key: "name",
      width: 220,
      render: (_, row) => (
        <div>
          <Typography.Text strong>{row.name}</Typography.Text>
          <div>
            <Typography.Text type="secondary" style={{ fontSize: 11, wordBreak: "break-all" }}>
              ID：{row.keyId}
            </Typography.Text>
          </div>
          {row.rotatedFrom ? (
            <div>
              <Typography.Text type="secondary" style={{ fontSize: 11, wordBreak: "break-all" }}>
                轮换自：{row.rotatedFrom}
              </Typography.Text>
            </div>
          ) : null}
        </div>
      ),
    },
    {
      title: "密钥前缀",
      dataIndex: "keyPrefix",
      width: 150,
      render: (v: string) => (
        <Tooltip title="仅展示密钥前缀；完整明文只在创建或轮换成功时显示一次">
          <Typography.Text code>{v || "-"}</Typography.Text>
        </Tooltip>
      ),
    },
    {
      title: "调用方",
      key: "caller",
      width: 180,
      render: (_, row) => {
        const meta = CALLER_TYPE_META[row.callerType];
        return (
          <div>
            <Tooltip title={`调用方类型：${row.callerType}`}>
              <Tag color={meta?.color ?? "default"} style={{ marginInlineEnd: 0 }}>
                {meta?.label ?? row.callerType}
              </Tag>
            </Tooltip>
            <div style={{ marginTop: 4 }}>
              <Typography.Text style={{ fontSize: 13 }}>{row.callerName || "-"}</Typography.Text>
            </div>
          </div>
        );
      },
    },
    {
      title: "绑定用户",
      dataIndex: "boundUid",
      width: 150,
      render: (v: string | null, row) => {
        if (v) return <Typography.Text code>{v}</Typography.Text>;
        return row.callerType === "external" ? (
          <Typography.Text type="secondary">未绑定</Typography.Text>
        ) : (
          <span>-</span>
        );
      },
    },
    {
      title: "允许工具",
      dataIndex: "allowedTools",
      width: 210,
      render: (v: string[]) => <ToolTags tools={v} />,
    },
    {
      title: "状态",
      dataIndex: "status",
      width: 140,
      render: (v: McpKeyStatus, row) => {
        const meta = STATUS_META[v] ?? { label: v, color: "default" };
        return (
          <Space size={2} direction="vertical">
            <Tag color={meta.color} style={{ marginInlineEnd: 0 }}>
              {meta.label}
            </Tag>
            {v === "revoked" && row.revokedAt ? (
              <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                吊销于 {formatTime(row.revokedAt)}
              </Typography.Text>
            ) : null}
          </Space>
        );
      },
    },
    {
      title: "过期时间",
      dataIndex: "expiresAt",
      width: 190,
      render: (v: string | null) => {
        if (!v) return <Typography.Text type="secondary">永不过期</Typography.Text>;
        const expired = dayjs(v).isBefore(dayjs());
        return (
          <Space size={4} wrap>
            <span>{formatTime(v)}</span>
            {expired ? (
              <Tag color="red" style={{ marginInlineEnd: 0 }}>
                已过期
              </Tag>
            ) : null}
          </Space>
        );
      },
    },
    {
      title: "最近使用",
      dataIndex: "lastUsedAt",
      width: 170,
      render: (v: string | null) =>
        v ? formatTime(v) : <Typography.Text type="secondary">从未使用</Typography.Text>,
    },
    {
      title: "创建",
      key: "created",
      width: 190,
      render: (_, row) => (
        <div style={{ fontSize: 13 }}>
          <div>{formatTime(row.createdAt)}</div>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            创建人：{row.createdBy || "-"}
          </Typography.Text>
        </div>
      ),
    },
  ];

  // viewer 不渲染操作列；后端仍会拒绝非 admin 的写请求。
  if (isAdmin) {
    columns.push({
      title: "操作",
      key: "actions",
      width: 250,
      fixed: "right",
      render: (_, row) => {
        if (row.status === "revoked") {
          return (
            <Tooltip title="密钥已吊销，不可再编辑、启用或轮换">
              <Typography.Text type="secondary">不可操作</Typography.Text>
            </Tooltip>
          );
        }
        return (
          <Space size={2} wrap>
            <Button size="small" type="link" onClick={() => openEdit(row)}>
              编辑
            </Button>
            {row.status === "active" ? (
              <Button size="small" type="link" onClick={() => openRotate(row)}>
                轮换
              </Button>
            ) : null}
            <Button size="small" type="link" onClick={() => toggleKeyStatus(row)}>
              {row.status === "active" ? "禁用" : "启用"}
            </Button>
            <Button size="small" type="link" danger onClick={() => openRevoke(row)}>
              吊销
            </Button>
          </Space>
        );
      },
    });
  }

  return (
    <div>
      <Alert
        type="info"
        showIcon
        style={{ marginBottom: 16 }}
        message="MCP API Key 管理"
        description={
          isAdmin
            ? "用于签发调用内容域 MCP 工具（board / note / quiz）的访问密钥。完整密钥仅在创建或轮换成功时显示一次，请立即保存；禁用、启用、轮换与吊销等操作均记入审计日志。"
            : "当前为只读角色（viewer），可查看密钥清单与调用策略；创建、编辑、禁用/启用、轮换与吊销需管理员（admin）。"
        }
      />

      <Space wrap style={{ marginBottom: 16 }}>
        <Input
          allowClear
          placeholder="搜索名称 / 调用方 / keyId / 密钥前缀"
          aria-label="搜索 MCP API Key"
          value={fQ}
          onChange={(e) => onKeywordChange(e.target.value)}
          onPressEnter={queryByKeyword}
          style={{ width: 280 }}
        />
        <Select
          allowClear
          placeholder="调用方类型"
          aria-label="按调用方类型筛选"
          value={fCallerType}
          onChange={onCallerTypeChange}
          options={CALLER_TYPE_OPTIONS}
          style={{ width: 160 }}
        />
        <Select
          allowClear
          placeholder="状态"
          aria-label="按状态筛选"
          value={fStatus}
          onChange={onStatusChange}
          options={STATUS_FILTER_OPTIONS}
          style={{ width: 140 }}
        />
        <Select
          allowClear
          showSearch
          optionFilterProp="label"
          placeholder="允许工具（精确匹配）"
          aria-label="按允许工具筛选"
          value={fTool}
          onChange={onToolChange}
          options={filterToolOptions}
          style={{ width: 220 }}
        />
        <Button type="primary" onClick={queryByKeyword}>
          查询
        </Button>
        <Button onClick={resetFilters}>重置</Button>
        {isAdmin ? (
          <Button type="primary" icon={<PlusOutlined />} onClick={openCreate}>
            新建密钥
          </Button>
        ) : null}
        <Button
          icon={<ReloadOutlined />}
          aria-label="刷新 MCP API Key 列表"
          onClick={() => setReloadToken((t) => t + 1)}
        >
          刷新
        </Button>
      </Space>

      <Table<McpKey>
        rowKey="keyId"
        columns={columns}
        dataSource={items}
        loading={loading}
        scroll={{ x: isAdmin ? 1860 : 1600 }}
        locale={{ emptyText: hasActiveFilters ? "没有符合筛选条件的 API Key" : "暂无 MCP API Key" }}
        pagination={{
          current: page,
          pageSize,
          showSizeChanger: true,
          pageSizeOptions: [10, 20, 50],
          showTotal: (t) => `共 ${t} 个密钥`,
          onChange: (p, ps) => {
            setPage(p);
            setPageSize(ps);
          },
        }}
      />

      {isAdmin ? (
        <>
          {/* 新建密钥 */}
          <Modal
            title="新建 MCP API Key"
            open={createOpen}
            width={680}
            onOk={() => void submitCreate()}
            onCancel={closeCreate}
            okText="创建并生成密钥"
            cancelText="取消"
            confirmLoading={saving}
            maskClosable={false}
            forceRender
          >
            <Alert
              type="info"
              showIcon
              style={{ marginBottom: 16 }}
              message="完整密钥仅在创建成功时展示一次"
              description="创建后服务端只保存密钥摘要，关闭结果窗口后无法再次查看明文；请立即复制并妥善保管。"
            />
            <Form<CreateFormValues>
              form={createForm}
              layout="vertical"
              initialValues={CREATE_DEFAULTS}
              autoComplete="off"
            >
              <Row gutter={12}>
                <Col xs={24} sm={12}>
                  <Form.Item
                    name="name"
                    label="名称"
                    rules={[
                      { required: true, whitespace: true, message: "请输入密钥名称" },
                      { max: 64, message: "名称不能超过 64 个字符" },
                    ]}
                  >
                    <Input placeholder="例如：第三方笔记助手 / 内部检索服务" maxLength={64} />
                  </Form.Item>
                </Col>
                <Col xs={24} sm={12}>
                  <Form.Item
                    name="callerType"
                    label="调用方类型"
                    extra="service 供内部服务调用（需填写服务名，X-Uid 指定用户）；third_party 供第三方服务调用（需填写服务名，每次请求用 X-Uid 指定用户）；external 供外部客户端调用（绑定固定用户 UID）。"
                    rules={[{ required: true, message: "请选择调用方类型" }]}
                  >
                    <Select options={CALLER_TYPE_OPTIONS} />
                  </Form.Item>
                </Col>
                <Col xs={24} sm={12}>
                  <Form.Item
                    name="callerName"
                    label={createCallerType === "external" ? "调用方名称" : createCallerType === "third_party" ? "第三方服务名" : "调用方服务名"}
                    extra={
                      createCallerType === "service"
                        ? "必填：内部服务标识，小写字母 / 数字及 . _ -，以字母或数字开头，例如 app-ts。"
                        : createCallerType === "third_party"
                          ? "必填：第三方服务标识，小写字母 / 数字及 . _ -，以字母或数字开头，例如 partner-acme；每次请求通过 X-Uid 指定代表的用户。"
                          : "选填：外部客户端名称，不超过 64 个字符；留空时服务端默认记为 external。"
                    }
                    rules={
                      createCallerType === "external"
                        ? [{ max: 64, message: "调用方名称不能超过 64 个字符" }]
                        : [
                            {
                              required: true,
                              whitespace: true,
                              message: createCallerType === "third_party" ? "第三方服务必须填写服务名" : "服务调用方必须填写服务名",
                            },
                            { validator: validateServiceCallerName },
                          ]
                    }
                  >
                    <Input
                      placeholder={createCallerType === "service" ? "例如：app-ts / note-agent" : createCallerType === "third_party" ? "例如：partner-acme" : "选填，默认 external"}
                      maxLength={64}
                    />
                  </Form.Item>
                </Col>
                {createCallerType === "external" ? (
                  <Col xs={24} sm={12}>
                    <Form.Item
                      name="boundUid"
                      label="绑定用户 UID"
                      extra="外部调用方必填：绑定用户的正整数 UID（以字符串提交，避免大整数精度丢失），仅可访问该用户的资源。"
                      rules={[
                        { required: true, whitespace: true, message: "外部调用方必须绑定用户 UID" },
                        { validator: validateBoundUid },
                      ]}
                    >
                      <Input
                        placeholder="例如 233830818118639616"
                        inputMode="numeric"
                        maxLength={19}
                        autoComplete="off"
                      />
                    </Form.Item>
                  </Col>
                ) : null}
                <Col span={24}>
                  <Form.Item
                    name="allowedTools"
                    label="允许的工具"
                    extra="至少选择 1 个；按业务分组勾选，可按组全选。"
                    rules={TOOL_REQUIRED_RULES}
                  >
                    <ToolPicker />
                  </Form.Item>
                </Col>
                <Col span={24}>
                  <Form.Item name="expiresAt" label="过期时间" extra={EXPIRY_HINT} rules={expiryRules(null)}>
                    <DatePicker
                      showTime={{ format: "HH:mm" }}
                      format="YYYY-MM-DD HH:mm"
                      placeholder="留空表示永不过期"
                      style={{ width: "100%" }}
                      disabledDate={disabledPastDate}
                    />
                  </Form.Item>
                </Col>
              </Row>
            </Form>
          </Modal>

          {/* 编辑策略：名称 / 允许工具 / 过期时间 */}
          <Modal
            title={editTarget ? `编辑策略 · ${editTarget.name}` : "编辑策略"}
            open={editTarget !== null}
            width={640}
            onOk={() => void submitEdit()}
            onCancel={closeEdit}
            okText="保存"
            cancelText="取消"
            confirmLoading={saving}
            maskClosable={false}
            forceRender
          >
            <Alert
              type="info"
              showIcon
              style={{ marginBottom: 16 }}
              message="仅可调整名称、允许工具与过期时间"
              description="调用方类型、调用方名称、绑定用户与密钥明文不可通过编辑修改；如需更换调用方或密钥，请新建或轮换。已吊销的密钥不可编辑。"
            />
            <Form<EditFormValues> form={editForm} layout="vertical" autoComplete="off">
              <Form.Item
                name="name"
                label="名称"
                rules={[
                  { required: true, whitespace: true, message: "请输入密钥名称" },
                  { max: 64, message: "名称不能超过 64 个字符" },
                ]}
              >
                <Input placeholder="密钥名称" maxLength={64} />
              </Form.Item>
              <Form.Item name="allowedTools" label="允许的工具" extra="至少选择 1 个；只读工具与写入工具按业务分组，可按组全选。" rules={TOOL_REQUIRED_RULES}>
                <ToolPicker />
              </Form.Item>
              <Form.Item
                name="expiresAt"
                label="过期时间"
                extra="留空表示清除过期时间、永不过期；保持原值不变时不会提交过期时间。新设置的时间必须晚于当前时间。"
                rules={expiryRules(editOriginalExpiry)}
              >
                <DatePicker
                  showTime={{ format: "HH:mm" }}
                  format="YYYY-MM-DD HH:mm"
                  placeholder="留空表示永不过期"
                  style={{ width: "100%" }}
                  disabledDate={disabledPastDate}
                />
              </Form.Item>
            </Form>
          </Modal>

          {/* 轮换：新密钥明文 + 旧密钥宽限期 */}
          <Modal
            title={rotateTarget ? `轮换密钥 · ${rotateTarget.name}` : "轮换密钥"}
            open={rotateTarget !== null}
            width={560}
            onOk={() => void submitRotate()}
            onCancel={closeRotate}
            okText="确认轮换"
            cancelText="取消"
            confirmLoading={saving}
            maskClosable={false}
          >
            <Alert
              type="warning"
              showIcon
              style={{ marginBottom: 12 }}
              message="轮换会生成新密钥并仅展示一次明文"
              description="旧密钥在设定的宽限期内仍可用，宽限期结束后自动失效；填写 0 表示旧密钥立即失效。请确保调用方在宽限期内完成替换。"
            />
            {rotateTarget ? (
              <Typography.Paragraph style={{ marginBottom: 12 }}>
                <Typography.Text type="secondary">当前密钥前缀：</Typography.Text>
                <Typography.Text code>{rotateTarget.keyPrefix || "-"}</Typography.Text>
              </Typography.Paragraph>
            ) : null}
            <Form layout="vertical" autoComplete="off">
              <Form.Item
                label="旧密钥宽限期（秒）"
                extra="默认 300 秒，可填 0..86400；宽限期越长，密钥泄露后的风险窗口越大。"
              >
                <InputNumber
                  min={0}
                  max={86400}
                  step={60}
                  precision={0}
                  aria-label="旧密钥宽限期（秒）"
                  value={rotateGrace}
                  onChange={(v) => setRotateGrace(typeof v === "number" ? v : null)}
                  style={{ width: "100%" }}
                  addonAfter="秒"
                />
              </Form.Item>
            </Form>
          </Modal>

          {/* 吊销：不可恢复，可选原因 */}
          <Modal
            title={revokeTarget ? `吊销 API Key · ${revokeTarget.name}` : "吊销 API Key"}
            open={revokeTarget !== null}
            width={560}
            onOk={() => void submitRevoke()}
            onCancel={closeRevoke}
            okText="确认吊销"
            okButtonProps={{ danger: true }}
            cancelText="取消"
            confirmLoading={saving}
            maskClosable={false}
          >
            <Alert
              type="warning"
              showIcon
              style={{ marginBottom: 12 }}
              message="吊销为不可恢复操作"
              description="吊销后该密钥不可恢复：不能编辑、启用或轮换；使用该密钥的调用方会在校验缓存过期后鉴权失败（默认最长约 15 秒）。如需恢复访问，只能新建密钥。"
            />
            {revokeTarget ? (
              <Typography.Paragraph style={{ marginBottom: 12 }}>
                <Typography.Text type="secondary">密钥前缀：</Typography.Text>
                <Typography.Text code>{revokeTarget.keyPrefix || "-"}</Typography.Text>
                {revokeTarget.callerName ? (
                  <Typography.Text type="secondary">（调用方：{revokeTarget.callerName}）</Typography.Text>
                ) : null}
              </Typography.Paragraph>
            ) : null}
            <Input.TextArea
              rows={3}
              value={revokeReason}
              onChange={(e) => setRevokeReason(e.target.value)}
              placeholder="吊销原因（选填，将记入审计日志）"
              maxLength={255}
              showCount
              aria-label="吊销原因"
            />
          </Modal>

          {/* 一次性密钥结果：关闭即丢弃 secret，不写入列表状态 */}
          <Modal
            title={secretResult?.mode === "rotate" ? "密钥已轮换" : "密钥已创建"}
            open={secretResult !== null}
            width={640}
            onCancel={closeSecretResult}
            closable={false}
            keyboard={false}
            maskClosable={false}
            footer={
              <Button type="primary" onClick={closeSecretResult}>
                我已保存，关闭
              </Button>
            }
          >
            {secretResult ? (
              <>
                <Alert
                  type="warning"
                  showIcon
                  style={{ marginBottom: 12 }}
                  message="请立即复制并妥善保存密钥"
                  description="完整密钥仅在此处展示一次，关闭后无法再次查看；服务端只保存密钥摘要。请勿将密钥写入代码仓库、日志、聊天记录或工单；如疑似泄露，请立即轮换或吊销。"
                />
                <Descriptions size="small" column={1} bordered style={{ marginBottom: 12 }}>
                  <Descriptions.Item label="名称">{secretResult.key.name}</Descriptions.Item>
                  <Descriptions.Item label="密钥前缀">
                    <Typography.Text code>{secretResult.key.keyPrefix || "-"}</Typography.Text>
                  </Descriptions.Item>
                  <Descriptions.Item label="调用方">
                    {callerTypeText(secretResult.key.callerType)}
                    {secretResult.key.callerName ? ` · ${secretResult.key.callerName}` : ""}
                    {secretResult.key.callerType === "external" && secretResult.key.boundUid
                      ? ` · 绑定 UID ${secretResult.key.boundUid}`
                      : ""}
                  </Descriptions.Item>
                  <Descriptions.Item label="允许工具">
                    <ToolTags tools={secretResult.key.allowedTools} />
                  </Descriptions.Item>
                  <Descriptions.Item label="过期时间">
                    {secretResult.key.expiresAt ? formatTime(secretResult.key.expiresAt) : "永不过期"}
                  </Descriptions.Item>
                  {secretResult.oldKey ? (
                    <Descriptions.Item label="旧密钥">
                      <Typography.Text code>{secretResult.oldKey.keyPrefix || "-"}</Typography.Text>
                      {" · "}
                      {oldKeyStatusText(secretResult.oldKey)}
                    </Descriptions.Item>
                  ) : null}
                </Descriptions>
                <Typography.Text strong>完整密钥（仅显示一次）</Typography.Text>
                <div style={{ display: "flex", gap: 8, alignItems: "flex-start", marginTop: 8 }}>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <Input.TextArea
                      readOnly
                      value={secretResult.secret}
                      autoSize={{ minRows: 1, maxRows: 3 }}
                      spellCheck={false}
                      aria-label="完整 API 密钥明文"
                      onFocus={(e) => e.currentTarget.select()}
                      style={{ fontFamily: MONO_FONT, wordBreak: "break-all", fontSize: 13 }}
                    />
                  </div>
                  <Button icon={<CopyOutlined />} style={{ flex: "none" }} onClick={() => void copySecret()}>
                    复制密钥
                  </Button>
                </div>
              </>
            ) : null}
          </Modal>
        </>
      ) : null}
    </div>
  );
}
