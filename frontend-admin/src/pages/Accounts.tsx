import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Alert,
  App as AntApp,
  Button,
  Drawer,
  Dropdown,
  Form,
  Input,
  Modal,
  Select,
  Space,
  Switch,
  Table,
  Tabs,
  Tag,
  Tooltip,
  Typography,
} from "antd";
import type { MenuProps } from "antd";
import {
  CheckCircleFilled,
  DownOutlined,
  PlusOutlined,
  ReloadOutlined,
  UserSwitchOutlined,
} from "@ant-design/icons";
import type { ColumnsType } from "antd/es/table";
import {
  accountsApi,
  isInviteResult,
  type ConsoleUserCreateBody,
  type ConsoleUserUpdateBody,
  type ConsoleUserInviteResult,
  type ConsoleUserItem,
  type ConsoleUserStatus,
} from "../api/accounts";
import type { AdminRole } from "../api/types";
import { useAuth } from "../auth";
import { formatTime } from "../components/format";
import InfoNotice from "../components/InfoNotice";
import ProfileModal from "../components/ProfileModal";
import { PASSWORD_HINT, passwordPolicyValidator } from "../components/password-policy";
import {
  canManageAccounts,
  ROLE_CAPABILITIES,
  ROLE_META,
  ROLE_OPTIONS,
  ROLE_ORDER,
} from "../roles";

const STATUS_META: Record<ConsoleUserStatus, { label: string; color: string }> = {
  active: { label: "正常", color: "green" },
  invited: { label: "待激活", color: "orange" },
  disabled: { label: "已禁用", color: "default" },
  locked: { label: "已锁定", color: "red" },
};

const STATUS_FILTER_OPTIONS: { value: ConsoleUserStatus; label: string }[] = [
  { value: "active", label: "正常" },
  { value: "invited", label: "待激活" },
  { value: "disabled", label: "已禁用" },
  { value: "locked", label: "已锁定" },
];

/** 邀请响应里的 activationPath 是相对路径；展示时补全为当前控制台 origin 的完整 URL。 */
function fullActivationUrl(path: string): string {
  if (/^https?:\/\//i.test(path)) return path;
  const prefix = path.startsWith("/") ? "" : "/";
  return `${window.location.origin}${prefix}${path}`;
}

function errorMessage(err: unknown, fallback: string): string {
  return err instanceof Error ? err.message : fallback;
}

/**
 * 后端 status 只有 active / invited / disabled；「锁定」由 failed_logins +
 * locked_until 表达。这里派生展示状态，供状态标签与筛选使用。
 */
function effectiveStatus(row: ConsoleUserItem): ConsoleUserStatus {
  if (row.lockedUntil) {
    const until = new Date(row.lockedUntil).getTime();
    if (Number.isFinite(until) && until > Date.now()) return "locked";
  }
  return row.status;
}

/** 角色选中后的权限摘要，帮助管理员在开户 / 改角色时看清可操作范围。 */
function RoleScopeHint({ role }: { role?: AdminRole }) {
  if (!role) return null;
  const meta = ROLE_META[role];
  if (!meta) return null;
  return (
    <div
      style={{
        marginBottom: 16,
        padding: "10px 12px",
        borderRadius: 8,
        background: "#fafafa",
        border: "1px solid #f0f0f0",
      }}
    >
      <Space size={6} wrap style={{ marginBottom: 6 }}>
        <Tag color={meta.color}>{meta.label}</Tag>
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          {meta.code}
        </Typography.Text>
      </Space>
      <div style={{ fontSize: 13, color: "#4b5563", marginBottom: 4 }}>{meta.description}</div>
      <ul style={{ margin: 0, paddingLeft: 18, fontSize: 12, color: "#6b7280", lineHeight: 1.9 }}>
        {meta.scope.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ul>
    </div>
  );
}

interface CreateFormValues {
  username: string;
  displayName: string;
  email?: string;
  phone?: string;
  department?: string;
  title?: string;
  role: AdminRole;
  password?: string;
  remark?: string;
}

interface EditFormValues {
  displayName: string;
  email?: string;
  phone?: string;
  department?: string;
  title?: string;
  role: AdminRole;
  remark?: string;
}

interface PasswordFormValues {
  password: string;
}

/** 账户状态操作（启用 / 禁用需二次确认并填写原因）。 */
interface StatusTarget {
  item: ConsoleUserItem;
  next: "active" | "disabled";
}

export default function Accounts() {
  const { me } = useAuth();
  const isAdmin = canManageAccounts(me?.role);
  const { message, modal } = AntApp.useApp();

  const [items, setItems] = useState<ConsoleUserItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [reloadToken, setReloadToken] = useState(0);
  const [saving, setSaving] = useState(false);

  // 筛选
  const [keyword, setKeyword] = useState("");
  const [roleFilter, setRoleFilter] = useState<AdminRole | undefined>(undefined);
  const [statusFilter, setStatusFilter] = useState<ConsoleUserStatus | undefined>(undefined);

  // 新建
  const [createOpen, setCreateOpen] = useState(false);
  const [createMode, setCreateMode] = useState<"invite" | "password">("invite");
  const [activationResult, setActivationResult] = useState<ConsoleUserInviteResult | null>(null);
  const [roleMatrixOpen, setRoleMatrixOpen] = useState(false);

  // 编辑
  const [editTarget, setEditTarget] = useState<ConsoleUserItem | null>(null);
  const [profileTarget, setProfileTarget] = useState<ConsoleUserItem | null>(null);

  // 状态切换
  const [statusTarget, setStatusTarget] = useState<StatusTarget | null>(null);
  const [statusReason, setStatusReason] = useState("");

  // 重置密码
  const [resetTarget, setResetTarget] = useState<ConsoleUserItem | null>(null);

  const [createForm] = Form.useForm<CreateFormValues>();
  const [editForm] = Form.useForm<EditFormValues>();
  const [passwordForm] = Form.useForm<PasswordFormValues>();
  const createRole = Form.useWatch("role", createForm) as AdminRole | undefined;
  const editRole = Form.useWatch("role", editForm) as AdminRole | undefined;

  const load = useCallback(async () => {
    // viewer 不请求任何接口（页面主体直接给 403）
    if (!isAdmin) return;
    setLoading(true);
    try {
      const res = await accountsApi.list();
      setItems(res.items ?? []);
    } catch (err) {
      message.error(errorMessage(err, "加载控制台账户失败"));
    } finally {
      setLoading(false);
    }
  }, [isAdmin, message]);

  useEffect(() => {
    void load();
  }, [load, reloadToken]);

  // 打开编辑抽屉时回填表单（Form 已随 Drawer 挂载）。
  useEffect(() => {
    if (!editTarget) return;
    editForm.setFieldsValue({
      displayName: editTarget.displayName ?? "",
      email: editTarget.email ?? "",
      phone: editTarget.phone ?? "",
      department: editTarget.department ?? "",
      title: editTarget.title ?? "",
      role: editTarget.role,
      remark: editTarget.remark ?? "",
    });
  }, [editTarget, editForm]);

  const filtered = useMemo(() => {
    const kw = keyword.trim().toLowerCase();
    return items.filter((item) => {
      if (roleFilter && item.role !== roleFilter) return false;
      if (statusFilter && effectiveStatus(item) !== statusFilter) return false;
      if (!kw) return true;
      return [item.username, item.displayName, item.email, item.department]
        .filter((v): v is string => typeof v === "string" && v.length > 0)
        .some((v) => v.toLowerCase().includes(kw));
    });
  }, [items, keyword, roleFilter, statusFilter]);

  const resetFilters = () => {
    setKeyword("");
    setRoleFilter(undefined);
    setStatusFilter(undefined);
  };

  const openCreate = () => {
    createForm.resetFields();
    setCreateMode("invite");
    setCreateOpen(true);
  };

  const submitCreate = async () => {
    const values = await createForm.validateFields().catch(() => null);
    if (!values) return;
    const body: ConsoleUserCreateBody = {
      username: values.username.trim(),
      displayName: values.displayName.trim(),
      email: values.email?.trim() || undefined,
      phone: values.phone?.trim() || undefined,
      department: values.department?.trim() || undefined,
      title: values.title?.trim() || undefined,
      role: values.role,
      mode: createMode,
      remark: values.remark?.trim() || undefined,
    };
    if (createMode === "password") body.password = values.password;
    setSaving(true);
    try {
      const result = await accountsApi.create(body);
      setCreateOpen(false);
      setReloadToken((t) => t + 1);
      if (isInviteResult(result)) {
        setActivationResult(result);
        message.success(`账户 ${result.username} 已创建，激活链接已生成`);
      } else {
        message.success(`账户 ${result.username} 已创建（${ROLE_META[result.role]?.label ?? result.role}）`);
      }
    } catch (err) {
      // 409 = 用户名已存在；400 = 参数校验，均透传后端 detail（保持弹窗打开）
      message.error(errorMessage(err, "创建账户失败"));
    } finally {
      setSaving(false);
    }
  };

  const submitEdit = async () => {
    if (!editTarget) return;
    const values = await editForm.validateFields().catch(() => null);
    if (!values) return;
    setSaving(true);
    try {
      const body: ConsoleUserUpdateBody = {
        displayName: values.displayName?.trim() ?? "",
        email: values.email?.trim() ?? "",
        phone: values.phone?.trim() ?? "",
        department: values.department?.trim() ?? "",
        title: values.title?.trim() ?? "",
        remark: values.remark?.trim() ?? "",
      };
      // 后端对「修改自己的角色」直接 400（即使值没变），编辑自己时省略 role。
      if (editTarget.username !== me?.username) body.role = values.role;
      await accountsApi.update(editTarget.id, body);
      message.success(`账户 ${editTarget.username} 已更新`);
      setEditTarget(null);
      setReloadToken((t) => t + 1);
    } catch (err) {
      message.error(errorMessage(err, "更新账户失败"));
    } finally {
      setSaving(false);
    }
  };

  const submitStatus = async () => {
    if (!statusTarget) return;
    const reason = statusReason.trim();
    if (statusTarget.next === "disabled" && !reason) {
      message.warning("请填写禁用原因");
      return;
    }
    setSaving(true);
    try {
      await accountsApi.setStatus(statusTarget.item.id, statusTarget.next, reason || undefined);
      message.success(`账户 ${statusTarget.item.username} 已${statusTarget.next === "disabled" ? "禁用" : "启用"}`);
      setStatusTarget(null);
      setStatusReason("");
      setReloadToken((t) => t + 1);
    } catch (err) {
      message.error(errorMessage(err, "切换账户状态失败"));
    } finally {
      setSaving(false);
    }
  };

  const submitResetPassword = async () => {
    if (!resetTarget) return;
    const values = await passwordForm.validateFields().catch(() => null);
    if (!values) return;
    setSaving(true);
    try {
      await accountsApi.resetPassword(resetTarget.id, values.password);
      message.success(`账户 ${resetTarget.username} 的密码已重置`);
      setResetTarget(null);
      passwordForm.resetFields();
      setReloadToken((t) => t + 1);
    } catch (err) {
      message.error(errorMessage(err, "重置密码失败"));
    } finally {
      setSaving(false);
    }
  };

  const regenerateInvite = (row: ConsoleUserItem) => {
    modal.confirm({
      title: `重新生成 ${row.username} 的激活链接？`,
      content: "旧激活链接会立即失效，新链接展示后请复制发送给该账户。",
      okText: "生成",
      cancelText: "取消",
      onOk: async () => {
        try {
          const result = await accountsApi.invite(row.id);
          setActivationResult(result);
          setReloadToken((t) => t + 1);
        } catch (err) {
          message.error(errorMessage(err, "生成邀请链接失败"));
          throw err;
        }
      },
    });
  };

  const revokeSessions = (row: ConsoleUserItem) => {
    modal.confirm({
      title: `撤销 ${row.username} 的全部会话？`,
      content: "该账户当前所有登录设备会立即失效，需要重新登录。",
      okText: "撤销会话",
      okButtonProps: { danger: true },
      cancelText: "取消",
      onOk: async () => {
        try {
          await accountsApi.revokeSessions(row.id);
          message.success(`已撤销 ${row.username} 的全部会话`);
          setReloadToken((t) => t + 1);
        } catch (err) {
          message.error(errorMessage(err, "撤销会话失败"));
          throw err;
        }
      },
    });
  };

  const unlock = (row: ConsoleUserItem) => {
    modal.confirm({
      title: `解锁账户 ${row.username}？`,
      content: "解锁后该账户可以再次尝试登录，失败次数会被重置。",
      okText: "解锁",
      cancelText: "取消",
      onOk: async () => {
        try {
          await accountsApi.unlock(row.id);
          message.success(`账户 ${row.username} 已解锁`);
          setReloadToken((t) => t + 1);
        } catch (err) {
          message.error(errorMessage(err, "解锁账户失败"));
          throw err;
        }
      },
    });
  };

  const confirmDelete = (row: ConsoleUserItem) => {
    modal.confirm({
      title: `确认删除账户 ${row.username}？`,
      content: "删除后该账户的所有会话立即失效。不能删除当前登录账户，也不能删除最后一个管理员（后端会拦截）。",
      okText: "确认删除",
      okButtonProps: { danger: true },
      cancelText: "取消",
      onOk: async () => {
        try {
          await accountsApi.remove(row.id);
          message.success(`账户 ${row.username} 已删除`);
          setReloadToken((t) => t + 1);
        } catch (err) {
          message.error(errorMessage(err, "删除账户失败"));
          throw err;
        }
      },
    });
  };

  const actionMenu = (row: ConsoleUserItem): MenuProps => {
    const isSelf = row.username === me?.username;
    const items: MenuProps["items"] = [
      { key: "invite", label: "重新邀请" },
      { key: "profile", label: "管理头像和基本资料" },
      { key: "reset-password", label: "重置密码" },
      { key: "revoke-sessions", label: "撤销全部会话" },
      ...(effectiveStatus(row) === "locked" ? [{ key: "unlock", label: "解锁账户" }] : []),
      { type: "divider" as const },
      { key: "delete", label: "删除账户", danger: true, disabled: isSelf },
    ];
    return {
      items,
      onClick: ({ key, domEvent }) => {
        domEvent.stopPropagation();
        if (key === "invite") regenerateInvite(row);
        if (key === "profile") setProfileTarget(row);
        if (key === "reset-password") {
          setResetTarget(row);
          passwordForm.resetFields();
        }
        if (key === "revoke-sessions") revokeSessions(row);
        if (key === "unlock") unlock(row);
        if (key === "delete") confirmDelete(row);
      },
    };
  };

  const columns: ColumnsType<ConsoleUserItem> = [
    {
      title: "账户",
      key: "account",
      width: 220,
      render: (_, row) => (
        <div>
          <Space size={6} wrap>
            <Typography.Text strong>{row.displayName || row.username}</Typography.Text>
            {row.username === me?.username ? <Tag color="processing">当前账户</Tag> : null}
          </Space>
          <div>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              {row.username}
            </Typography.Text>
          </div>
        </div>
      ),
    },
    {
      title: "部门 / 职位",
      key: "org",
      width: 170,
      render: (_, row) => (
        <div style={{ fontSize: 13 }}>
          <div>{row.department || "-"}</div>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {row.title || "-"}
          </Typography.Text>
        </div>
      ),
    },
    {
      title: "角色",
      dataIndex: "role",
      width: 130,
      render: (v: AdminRole) => {
        const meta = ROLE_META[v];
        return (
          <Tooltip
            title={
              meta ? (
                <div style={{ maxWidth: 320 }}>
                  <div style={{ fontWeight: 600 }}>{meta.label}（{v}）</div>
                  <div style={{ marginTop: 4 }}>{meta.description}</div>
                  <ul style={{ margin: "6px 0 0", paddingLeft: 16, fontSize: 12, lineHeight: 1.7 }}>
                    {meta.scope.map((item) => (
                      <li key={item}>{item}</li>
                    ))}
                  </ul>
                </div>
              ) : (
                v
              )
            }
          >
            <Tag color={meta?.color ?? "default"}>{meta?.label ?? v}</Tag>
          </Tooltip>
        );
      },
    },
    {
      title: "状态",
      key: "status",
      width: 130,
      render: (_, row) => {
        const status = effectiveStatus(row);
        const meta = STATUS_META[status] ?? { label: status, color: "default" };
        return (
          <Space size={4} direction="vertical">
            <Tag color={meta.color}>{meta.label}</Tag>
            {status === "invited" && row.inviteExpiresAt ? (
              <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                邀请至 {formatTime(row.inviteExpiresAt)}
              </Typography.Text>
            ) : null}
            {status === "locked" ? (
              <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                锁定至 {formatTime(row.lockedUntil)}
              </Typography.Text>
            ) : null}
          </Space>
        );
      },
    },
    {
      title: "最近登录",
      key: "lastLogin",
      width: 190,
      render: (_, row) => (
        <div style={{ fontSize: 13 }}>
          <div>{formatTime(row.lastLoginAt)}</div>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {row.lastLoginIp || "-"}
          </Typography.Text>
        </div>
      ),
    },
    {
      title: "失败登录",
      dataIndex: "failedLogins",
      width: 90,
      align: "center",
      render: (v: number) => (v > 0 ? <Tag color="red">{v}</Tag> : <span>-</span>),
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
    {
      title: "启用",
      key: "enabled",
      width: 80,
      align: "center",
      render: (_, row) => {
        const status = effectiveStatus(row);
        const toggleable = status === "active" || status === "disabled";
        const isSelf = row.username === me?.username;
        return (
          <Tooltip
            title={
              isSelf
                ? "不能禁用当前登录账户"
                : toggleable
                  ? status === "active"
                    ? "点击禁用（需填写原因）"
                    : "点击启用"
                  : status === "locked"
                    ? "账户已锁定，请先解锁"
                    : "邀请尚未激活"
            }
          >
            <Switch
              size="small"
              checked={status === "active"}
              disabled={!isAdmin || !toggleable || isSelf}
              onChange={(checked) =>
                setStatusTarget({ item: row, next: checked ? "active" : "disabled" })
              }
            />
          </Tooltip>
        );
      },
    },
    {
      title: "操作",
      key: "action",
      width: 150,
      fixed: "right",
      render: (_, row) => (
        <Space size={4}>
          <Button size="small" onClick={() => setEditTarget(row)}>
            编辑
          </Button>
          <Dropdown menu={actionMenu(row)} trigger={["click"]}>
            <Button size="small">
              更多 <DownOutlined />
            </Button>
          </Dropdown>
        </Space>
      ),
    },
  ];

  // 非超级管理员：直接 403，且不触发任何请求（effect 内已有 isAdmin 守卫）
  if (!isAdmin) {
    const roleLabel = me ? ROLE_META[me.role]?.label ?? me.role : "未登录";
    return (
      <Alert
        type="error"
        showIcon
        message="403 无权限访问"
        description={`控制台账户与角色管理仅超级管理员（admin）可访问；当前角色为${roleLabel}。`}
      />
    );
  }

  return (
    <div>
      <InfoNotice
        persistKey="accounts-intro"
        style={{ marginBottom: 16 }}
        message="控制台账户（企业版）"
        description="超级管理员有且仅有一个，负责管理其他账户；普通管理员默认只读，可按需设置模块管理员。支持邀请激活、档案维护、启停、解锁、会话吊销与密码重置。"
      />

      <Space wrap style={{ marginBottom: 16 }}>
        <Input
          allowClear
          placeholder="搜索用户名 / 姓名 / 邮箱 / 部门"
          value={keyword}
          onChange={(e) => setKeyword(e.target.value)}
          style={{ width: 280 }}
        />
        <Select
          allowClear
          placeholder="角色"
          value={roleFilter}
          onChange={(v: AdminRole | undefined) => setRoleFilter(v)}
          options={ROLE_OPTIONS}
          style={{ width: 210 }}
        />
        <Select
          allowClear
          placeholder="状态"
          value={statusFilter}
          onChange={(v: ConsoleUserStatus | undefined) => setStatusFilter(v)}
          options={STATUS_FILTER_OPTIONS}
          style={{ width: 150 }}
        />
        <Button onClick={resetFilters}>重置筛选</Button>
        <Button icon={<UserSwitchOutlined />} onClick={() => setRoleMatrixOpen(true)}>
          角色权限说明
        </Button>
        <Button type="primary" icon={<PlusOutlined />} onClick={openCreate}>
          新建账户
        </Button>
        <Button icon={<ReloadOutlined />} onClick={() => setReloadToken((t) => t + 1)}>
          刷新
        </Button>
      </Space>

      <Table<ConsoleUserItem>
        rowKey="id"
        columns={columns}
        dataSource={filtered}
        loading={loading}
        scroll={{ x: 1320 }}
        locale={{ emptyText: items.length ? "没有符合筛选条件的账户" : "暂无控制台账户" }}
        pagination={{ pageSize: 20, showSizeChanger: true, showTotal: (t) => `共 ${t} 个账户` }}
      />

      {/* 新建账户：邀请激活（默认）/ 直接设密码 */}
      <Modal
        title="新建控制台账户"
        open={createOpen}
        width={640}
        onOk={() => void submitCreate()}
        onCancel={() => {
          setCreateOpen(false);
          createForm.resetFields();
        }}
        okText={createMode === "invite" ? "创建并生成邀请" : "创建账户"}
        cancelText="取消"
        confirmLoading={saving}
      >
        <Tabs
          activeKey={createMode}
          onChange={(key) => {
            setCreateMode(key as "invite" | "password");
            createForm.setFieldsValue({ password: undefined });
          }}
          items={[
            { key: "invite", label: "邀请激活" },
            { key: "password", label: "直接设密码" },
          ]}
        />
        <Form<CreateFormValues>
          form={createForm}
          layout="vertical"
          initialValues={{ role: "viewer" }}
          autoComplete="off"
        >
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "0 12px" }}>
            <Form.Item
              name="username"
              label="用户名"
              rules={[
                { required: true, message: "用户名必填" },
                { pattern: /^\S{2,64}$/, message: "2..64 个字符，不能包含空白" },
              ]}
            >
              <Input placeholder="登录用户名（创建后不可修改）" autoComplete="off" />
            </Form.Item>
            <Form.Item
              name="displayName"
              label="显示名"
              rules={[{ max: 64, message: "显示名不能超过 64 个字符" }]}
            >
              <Input placeholder="姓名 / 昵称（留空默认用户名）" autoComplete="off" />
            </Form.Item>
            <Form.Item
              name="email"
              label="邮箱"
              rules={[
                { type: "email", message: "邮箱格式不正确" },
                { max: 254, message: "邮箱不能超过 254 个字符" },
              ]}
            >
              <Input placeholder="选填，用于通知" autoComplete="off" />
            </Form.Item>
            <Form.Item name="phone" label="手机号" rules={[{ max: 32, message: "手机号不能超过 32 个字符" }]}>
              <Input placeholder="选填" autoComplete="off" />
            </Form.Item>
            <Form.Item name="department" label="部门" rules={[{ max: 64, message: "部门不能超过 64 个字符" }]}>
              <Input placeholder="选填" autoComplete="off" />
            </Form.Item>
            <Form.Item name="title" label="职位" rules={[{ max: 64, message: "职位不能超过 64 个字符" }]}>
              <Input placeholder="选填" autoComplete="off" />
            </Form.Item>
            <Form.Item name="role" label="角色" rules={[{ required: true, message: "请选择角色" }]}>
              <Select options={ROLE_OPTIONS.filter((option) => option.value !== "admin")} />
            </Form.Item>
          </div>
          <RoleScopeHint role={createRole} />
          {createMode === "password" ? (
            <Form.Item
              name="password"
              label="初始密码"
              preserve={false}
              extra={<span style={{ fontSize: 12 }}>{PASSWORD_HINT}</span>}
              rules={[
                { required: true, message: "请输入初始密码" },
                { validator: passwordPolicyValidator(() => createForm.getFieldValue("username")) },
              ]}
            >
              <Input.Password placeholder="至少 10 位，含 3 类以上字符" autoComplete="new-password" />
            </Form.Item>
          ) : (
            <InfoNotice
              style={{ marginBottom: 16 }}
              message="邀请激活"
              description="创建后生成一次性激活链接，由该账户自行设置密码；链接有有效期，过期可用「重新邀请」重发。"
            />
          )}
          <Form.Item name="remark" label="备注" rules={[{ max: 255, message: "备注不能超过 255 个字符" }]}>
            <Input.TextArea rows={2} showCount maxLength={255} placeholder="选填，例如入职批次 / 使用范围" />
          </Form.Item>
        </Form>
      </Modal>

      {/* 邀请链接结果 */}
      <Modal
        title="激活链接已生成"
        open={activationResult !== null}
        onCancel={() => setActivationResult(null)}
        footer={
          <Button type="primary" onClick={() => setActivationResult(null)}>
            完成
          </Button>
        }
      >
        {activationResult ? (
          <>
            <Alert
              type="success"
              showIcon
              style={{ marginBottom: 12 }}
              message={`账户 ${activationResult.username} 已就绪（待激活）`}
            />
            <Typography.Text>激活链接（复制后发送给该账户，打开后设置密码）：</Typography.Text>
            <Typography.Paragraph
              copyable={{ text: fullActivationUrl(activationResult.activationPath), tooltips: ["复制链接", "已复制"] }}
              code
              style={{ marginTop: 8, wordBreak: "break-all", whiteSpace: "pre-wrap" }}
            >
              {fullActivationUrl(activationResult.activationPath)}
            </Typography.Paragraph>
            <Typography.Text type="secondary">
              链接有效期至：{formatTime(activationResult.expiresAt)}（一次性，激活后立即失效）
            </Typography.Text>
          </>
        ) : null}
      </Modal>

      {/* 编辑档案 / 角色 */}
      <ProfileModal open={profileTarget !== null} userId={profileTarget?.id} onClose={() => setProfileTarget(null)} onSaved={() => { void load(); }} />
      <Drawer
        title={editTarget ? `编辑账户 · ${editTarget.username}` : ""}
        width={520}
        open={editTarget !== null}
        onClose={() => setEditTarget(null)}
        footer={
          <Space style={{ display: "flex", justifyContent: "flex-end" }}>
            <Button onClick={() => setEditTarget(null)}>取消</Button>
            <Button type="primary" loading={saving} onClick={() => void submitEdit()}>
              保存
            </Button>
          </Space>
        }
      >
        {editTarget ? (
          <Form<EditFormValues> form={editForm} layout="vertical">
            <Form.Item label="用户名">
              <Input value={editTarget.username} disabled />
            </Form.Item>
            <Form.Item
              name="displayName"
              label="显示名"
              rules={[{ max: 64, message: "显示名不能超过 64 个字符" }]}
            >
              <Input placeholder="留空则使用用户名" />
            </Form.Item>
            <Form.Item
              name="email"
              label="邮箱"
              rules={[
                { type: "email", message: "邮箱格式不正确" },
                { max: 254, message: "邮箱不能超过 254 个字符" },
              ]}
            >
              <Input placeholder="留空表示清除邮箱" />
            </Form.Item>
            <Form.Item name="phone" label="手机号" rules={[{ max: 32, message: "手机号不能超过 32 个字符" }]}>
              <Input />
            </Form.Item>
            <Form.Item name="department" label="部门" rules={[{ max: 64, message: "部门不能超过 64 个字符" }]}>
              <Input />
            </Form.Item>
            <Form.Item name="title" label="职位" rules={[{ max: 64, message: "职位不能超过 64 个字符" }]}>
              <Input />
            </Form.Item>
            <Form.Item
              name="role"
              label="角色"
              extra={editTarget?.username === me?.username ? "不能修改自己的角色" : undefined}
              rules={[{ required: true, message: "请选择角色" }]}
            >
              <Select options={ROLE_OPTIONS.filter((option) => option.value !== "admin" || editTarget?.role === "admin")} disabled={editTarget?.username === me?.username} />
            </Form.Item>
            <RoleScopeHint role={editRole} />
            <Form.Item name="remark" label="备注" rules={[{ max: 255, message: "备注不能超过 255 个字符" }]}>
              <Input.TextArea rows={3} showCount maxLength={255} />
            </Form.Item>
          </Form>
        ) : null}
      </Drawer>

      {/* 启用 / 禁用确认 */}
      <Modal
        title={
          statusTarget
            ? `${statusTarget.next === "disabled" ? "禁用" : "启用"}账户 · ${statusTarget.item.username}`
            : ""
        }
        open={statusTarget !== null}
        onOk={() => void submitStatus()}
        onCancel={() => {
          setStatusTarget(null);
          setStatusReason("");
        }}
        okText={statusTarget?.next === "disabled" ? "确认禁用" : "确认启用"}
        okButtonProps={{ danger: statusTarget?.next === "disabled" }}
        cancelText="取消"
        confirmLoading={saving}
      >
        {statusTarget?.next === "disabled" ? (
          <>
            <Alert
              type="warning"
              showIcon
              style={{ marginBottom: 12 }}
              message="禁用后该账户无法登录，现有会话会立即失效；操作会记入审计日志。"
            />
            <Input.TextArea
              rows={3}
              value={statusReason}
              onChange={(e) => setStatusReason(e.target.value)}
              placeholder="禁用原因（必填，将记入审计）"
            />
          </>
        ) : (
          <InfoNotice message="启用后该账户可重新登录管理后台。" />
        )}
      </Modal>

      {/* 重置密码 */}
      <Modal
        title={resetTarget ? `重置密码 · ${resetTarget.username}` : "重置密码"}
        open={resetTarget !== null}
        onOk={() => void submitResetPassword()}
        onCancel={() => {
          setResetTarget(null);
          passwordForm.resetFields();
        }}
        okText="确认重置"
        cancelText="取消"
        confirmLoading={saving}
      >
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 12 }}
          message="重置后该账户下次登录必须改密，且其现有会话全部失效。"
        />
        <Form<PasswordFormValues> form={passwordForm} layout="vertical">
          <Form.Item
            name="password"
            label="新密码"
            extra={<span style={{ fontSize: 12 }}>{PASSWORD_HINT}</span>}
            rules={[
              { required: true, message: "新密码必填" },
              { validator: passwordPolicyValidator(resetTarget?.username) },
            ]}
          >
            <Input.Password placeholder="至少 10 位，含 3 类以上字符" autoComplete="new-password" />
          </Form.Item>
        </Form>
      </Modal>

      {/* 角色权限说明 */}
      <Modal
        title="角色权限说明"
        open={roleMatrixOpen}
        onCancel={() => setRoleMatrixOpen(false)}
        footer={
          <Button type="primary" onClick={() => setRoleMatrixOpen(false)}>
            知道了
          </Button>
        }
        width={960}
      >
        <InfoNotice
          style={{ marginBottom: 16 }}
          message="所有角色都可以修改自己的资料和密码；业务写权限按模块授予。"
          description="超级管理员有且仅有一个，负责账户与角色管理；普通管理员默认只读，模块管理员只能操作获授权的业务域。"
        />
        <Table<{ key: string; label: string; roles: AdminRole[] }>
          rowKey="key"
          pagination={false}
          size="small"
          dataSource={ROLE_CAPABILITIES}
          columns={[
            { title: "能力 / 模块", dataIndex: "label", width: 250 },
            ...ROLE_ORDER.map((role) => ({
              title: (
                <div style={{ textAlign: "center" }}>
                  <Tag color={ROLE_META[role].color} style={{ marginInlineEnd: 0 }}>
                    {ROLE_META[role].label}
                  </Tag>
                  <div style={{ fontSize: 11, color: "#8c8c8c", fontWeight: 400 }}>{role}</div>
                </div>
              ),
              key: role,
              align: "center" as const,
              width: 112,
              render: (_: unknown, record: { roles: AdminRole[] }) =>
                record.roles.includes(role) ? (
                  <CheckCircleFilled style={{ color: "#52c41a", fontSize: 16 }} />
                ) : (
                  <span style={{ color: "#bfbfbf" }}>—</span>
                ),
            })),
          ]}
        />
        <div style={{ marginTop: 16, display: "grid", gap: 10 }}>
          {ROLE_ORDER.map((role) => (
            <div key={role} style={{ fontSize: 13 }}>
              <Tag color={ROLE_META[role].color}>{ROLE_META[role].label}</Tag>
              <Typography.Text type="secondary">{ROLE_META[role].description}</Typography.Text>
            </div>
          ))}
        </div>
      </Modal>
    </div>
  );
}
