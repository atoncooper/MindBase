import { useEffect, useState } from "react";
import { App as AntApp, Button, Input, Select, Space, Table, Tag, Tooltip } from "antd";
import { ReloadOutlined } from "@ant-design/icons";
import type { ColumnsType } from "antd/es/table";
import { useNavigate } from "react-router-dom";
import { api } from "../api/client";
import type { AuditItem } from "../api/types";
import { formatCents, formatTime } from "../components/format";
import InfoNotice from "../components/InfoNotice";

/** 操作 → 中文标签 / 颜色（未知 action 原样展示，不隐藏历史记录）。 */
const ACTION_META: Record<string, { label: string; color: string }> = {
  ban: { label: "封杀", color: "red" },
  unban: { label: "解封", color: "green" },
  approve: { label: "放行", color: "blue" },
  preview_content: { label: "预览内容", color: "geekblue" },
  login: { label: "登录", color: "default" },
  logout: { label: "登出", color: "default" },
  change_password: { label: "修改密码", color: "gold" },
  profile_update: { label: "修改个人资料", color: "blue" },
  // 登录安全事件（失败/新设备/新 IP/会话绑定不匹配）
  login_failed: { label: "登录失败", color: "red" },
  login_new_device: { label: "新设备登录", color: "orange" },
  login_new_ip: { label: "新 IP 登录", color: "orange" },
  session_device_mismatch: { label: "设备不匹配", color: "volcano" },
  session_ip_mismatch: { label: "IP 不匹配", color: "volcano" },
  // 支付运营与统一控制台账户管理
  pay_grant: { label: "补偿开通", color: "volcano" },
  pay_refund_approve: { label: "退款通过", color: "green" },
  pay_refund_reject: { label: "退款驳回", color: "red" },
  // SKU 目录写操作（app-admin 直写 pay_product）
  pay_product_create: { label: "新建商品", color: "cyan" },
  pay_product_update: { label: "修改商品", color: "blue" },
  pay_product_disable: { label: "下架商品", color: "orange" },
  pay_product_delete: { label: "删除商品", color: "red" },
  pay_ai_quota_update: { label: "修改会员 AI 额度", color: "blue" },
  pay_ai_quota_policy_update: { label: "修改会员 AI 策略", color: "blue" },
  pay_tier_resource_quota_update: { label: "修改云盘/沙箱额度", color: "blue" },
  pay_ai_quota_reset: { label: "恢复默认 AI 额度", color: "volcano" },
  pay_ai_quota_policy_reset: { label: "恢复默认 AI 策略", color: "volcano" },
  pay_tier_resource_quota_reset: { label: "恢复默认云盘/沙箱额度", color: "volcano" },
  account_create: { label: "新建账户", color: "cyan" },
  account_update: { label: "修改账户", color: "blue" },
  account_enable: { label: "启用账户", color: "green" },
  account_disable: { label: "禁用账户", color: "orange" },
  account_unlock: { label: "解锁账户", color: "green" },
  account_invite: { label: "重发邀请", color: "cyan" },
  account_activate: { label: "激活账户", color: "green" },
  account_logout_all: { label: "撤销全部会话", color: "orange" },
  account_password_reset: { label: "重置账户密码", color: "gold" },
  account_delete: { label: "删除账户", color: "red" },
  // MCP API Key 生命周期（app-admin 直管 mcp_api_keys）
  mcp_key_create: { label: "创建 MCP 密钥", color: "cyan" },
  mcp_key_update: { label: "修改 MCP 密钥", color: "blue" },
  mcp_key_disable: { label: "禁用 MCP 密钥", color: "orange" },
  mcp_key_enable: { label: "启用 MCP 密钥", color: "green" },
  mcp_key_revoke: { label: "吊销 MCP 密钥", color: "red" },
  mcp_key_rotate: { label: "轮换 MCP 密钥", color: "purple" },
  // 沙箱控制层写操作（app-admin 代理 + 双审计）
  "sandbox.execution.cancel": { label: "取消执行", color: "orange" },
  "sandbox.lease.release": { label: "回收租约", color: "orange" },
  "sandbox.console.exec": { label: "运维终端执行命令", color: "purple" },
  "sandbox.package.resolve": { label: "解析依赖", color: "cyan" },
  "sandbox.package.install": { label: "安装依赖", color: "geekblue" },
  "sandbox.package.rollback": { label: "回滚包层", color: "volcano" },
  "sandbox.storage.workspace.purge": { label: "清空工作区", color: "red" },
  "sandbox.storage.artifact.purge": { label: "清理产物", color: "red" },
};

const ACTION_OPTIONS = [
  { value: "", label: "全部操作" },
  { value: "ban", label: "封杀" },
  { value: "unban", label: "解封" },
  { value: "approve", label: "放行" },
  { value: "preview_content", label: "预览内容" },
  { value: "login", label: "登录" },
  { value: "logout", label: "登出" },
  { value: "change_password", label: "修改密码" },
  { value: "profile_update", label: "修改个人资料" },
  { value: "login_failed", label: "登录失败" },
  { value: "login_new_device", label: "新设备登录" },
  { value: "login_new_ip", label: "新 IP 登录" },
  { value: "session_device_mismatch", label: "设备不匹配" },
  { value: "session_ip_mismatch", label: "IP 不匹配" },
  { value: "pay_grant", label: "补偿开通" },
  { value: "pay_refund_approve", label: "退款通过" },
  { value: "pay_refund_reject", label: "退款驳回" },
  { value: "pay_product_create", label: "新建商品" },
  { value: "pay_product_update", label: "修改商品" },
  { value: "pay_product_disable", label: "下架商品" },
  { value: "pay_product_delete", label: "删除商品" },
  { value: "pay_ai_quota_update", label: "修改会员 AI 额度" },
  { value: "pay_ai_quota_policy_update", label: "修改会员 AI 策略" },
  { value: "pay_tier_resource_quota_update", label: "修改云盘/沙箱额度" },
  { value: "pay_ai_quota_reset", label: "恢复默认 AI 额度" },
  { value: "pay_ai_quota_policy_reset", label: "恢复默认 AI 策略" },
  { value: "pay_tier_resource_quota_reset", label: "恢复默认云盘/沙箱额度" },
  { value: "account_create", label: "新建账户" },
  { value: "account_update", label: "修改账户" },
  { value: "account_enable", label: "启用账户" },
  { value: "account_disable", label: "禁用账户" },
  { value: "account_unlock", label: "解锁账户" },
  { value: "account_invite", label: "重发邀请" },
  { value: "account_activate", label: "激活账户" },
  { value: "account_logout_all", label: "撤销全部会话" },
  { value: "account_password_reset", label: "重置账户密码" },
  { value: "account_delete", label: "删除账户" },
  { value: "mcp_key_create", label: "创建 MCP 密钥" },
  { value: "mcp_key_update", label: "修改 MCP 密钥" },
  { value: "mcp_key_disable", label: "禁用 MCP 密钥" },
  { value: "mcp_key_enable", label: "启用 MCP 密钥" },
  { value: "mcp_key_revoke", label: "吊销 MCP 密钥" },
  { value: "mcp_key_rotate", label: "轮换 MCP 密钥" },
  { value: "sandbox.execution.cancel", label: "取消执行" },
  { value: "sandbox.lease.release", label: "回收租约" },
  { value: "sandbox.console.exec", label: "运维终端执行命令" },
  { value: "sandbox.package.resolve", label: "解析依赖" },
  { value: "sandbox.package.install", label: "安装依赖" },
  { value: "sandbox.package.rollback", label: "回滚包层" },
  { value: "sandbox.storage.workspace.purge", label: "清空工作区" },
  { value: "sandbox.storage.artifact.purge", label: "清理产物" },
];

/** 审计目标类型 → 中文标签（未知类型原样展示）。 */
const TARGET_TYPE_LABEL: Record<string, string> = {
  share: "分享",
  membership: "会员",
  admin_user: "账户",
  pay_refund: "退款单",
  pay_product: "商品",
  pay_ai_quota: "会员 AI 额度",
  pay_ai_quota_policy: "会员 AI 策略",
  pay_tier_resource_quota: "云盘/沙箱额度",
  mcp_key: "MCP 密钥",
  session: "会话",
  sandbox_execution: "沙箱执行",
  sandbox_lease: "沙箱租约",
  sandbox_package_build: "沙箱构建",
  sandbox_workspace: "沙箱工作区",
  sandbox_artifacts: "沙箱产物",
};

const VIEW_MODE_LABEL: Record<string, string> = {
  text: "文本预览",
  markdown: "Markdown 预览",
  html: "HTML 文本预览",
  pdf: "PDF 预览",
  image: "图片预览",
  video: "视频预览",
  audio: "音频预览",
  unsupported: "无法预览",
};

/** 从 UA 中提取可读的浏览器/客户端 + 系统，避免表格里塞整段 UA。 */
function uaSummary(ua: string): string {
  const browser =
    /Edg\//.test(ua) ? "Edge"
    : /Chrome\//.test(ua) ? "Chrome"
    : /Firefox\//.test(ua) ? "Firefox"
    : /Safari\//.test(ua) ? "Safari"
    : /curl\//.test(ua) ? "curl"
    : /^node\b/i.test(ua) ? "Node"
    : /python-requests/i.test(ua) ? "Python"
    : ua.slice(0, 20) + (ua.length > 20 ? "…" : "");
  const os =
    /Windows/i.test(ua) ? "Windows"
    : /Mac OS X|Macintosh/i.test(ua) ? "macOS"
    : /Android/i.test(ua) ? "Android"
    : /iPhone|iPad/i.test(ua) ? "iOS"
    : /Linux/i.test(ua) ? "Linux"
    : "";
  return os ? `${browser} · ${os}` : browser;
}


/** pay_product 审计 detail 的一条行快照（admin_audit: "before={..} after={..}"）。 */
interface ProductAuditRow {
  code: string;
  title: string;
  durationDays: string;
  priceCents: string;
  tier: string;
  status: string;
  sort: string;
}

/** 解析行快照；空行（create 的 before / delete 的 after）由调用方传 "-"。 */
function parseProductSnapshot(text: string): ProductAuditRow | null {
  if (!text || text === "-") return null;
  const pick = (name: string): string => {
    const re = new RegExp("(?:^|[,{])" + name + "=([^,}]*)");
    return text.match(re)?.[1]?.trim() ?? "";
  };
  const row: ProductAuditRow = {
    code: pick("code"),
    title: pick("title"),
    durationDays: pick("durationDays"),
    priceCents: pick("priceCents"),
    tier: pick("tier"),
    status: pick("status"),
    sort: pick("sort"),
  };
  return row.code ? row : null;
}

const PRODUCT_DIFF_FIELDS: Array<[keyof ProductAuditRow, string]> = [
  ["title", "名称"],
  ["durationDays", "天数"],
  ["priceCents", "价格"],
  ["tier", "档位"],
  ["status", "状态"],
  ["sort", "排序"],
];

function productStatusLabel(status: string): string {
  if (status === "ACTIVE") return "在售";
  if (status === "DISABLED") return "下架";
  return status || "-";
}

function formatProductField(key: keyof ProductAuditRow, value: string): string {
  if (key === "priceCents") {
    const cents = Number(value);
    return Number.isFinite(cents) ? formatCents(cents) : value || "-";
  }
  if (key === "status") return productStatusLabel(value);
  if (key === "durationDays") return value ? value + " 天" : "-";
  return value || "-";
}

/** SKU 写操作 → 审核员可读文案（新建/改价/上下架/删除）。 */
function productAuditDetail(action: string, raw: string): string {
  const match = raw.match(/before=\{([^{}]*)\}\s+after=\{([^{}]*)\}/);
  if (!match) return raw || "-";
  const before = parseProductSnapshot(match[1]);
  const after = parseProductSnapshot(match[2]);
  const row = after ?? before;
  if (!row) return raw;
  if (action === "pay_product_create" && after) {
    return [
      "新建商品 " + after.code,
      after.title,
      formatProductField("priceCents", after.priceCents),
      formatProductField("durationDays", after.durationDays),
      "档位 " + (after.tier || "-"),
    ]
      .filter(Boolean)
      .join(" · ");
  }
  if (action === "pay_product_delete") {
    return "删除商品 " + (before?.code ?? row.code);
  }
  if (action === "pay_product_disable") {
    return "下架商品 " + (after?.code ?? row.code) + "（有历史订单引用，保留记录）";
  }
  if (before && after) {
    const changes = PRODUCT_DIFF_FIELDS.filter(([key]) => before[key] !== after[key]).map(
      ([key, label]) =>
        label + " " + formatProductField(key, before[key]) + " → " + formatProductField(key, after[key]),
    );
    return changes.length
      ? "修改商品 " + (after.code || before.code) + " · " + changes.join(" · ")
      : "修改商品 " + (after.code || before.code) + "（无字段变化）";
  }
  return raw;
}

/** MCP 密钥审计 detail 的字段解析与可读化（detail 为 key=value 串，name / callerName / reason 可能含空格）。 */
function mcpCallerTypeLabel(value: string): string {
  if (value === "service") return "服务";
  if (value === "external") return "外部";
  if (value === "third_party") return "第三方服务";
  return value || "-";
}

const MCP_UPDATE_FIELD_LABEL: Record<string, string> = {
  name: "名称",
  allowedTools: "允许工具",
  expiresAt: "过期时间",
};

/** Personal (self-service) keys prefix every detail with ownerUid=<uid> user=<uid>. */
function mcpKeyAuditDetail(action: string, raw: string): string {
  if (!raw) return "-";
  let ownerPrefix = "";
  const owner = raw.match(/^ownerUid=(\d+)\s+user=(\d+)\s+/);
  if (owner) {
    ownerPrefix = `个人 UID ${owner[2]} · `;
    raw = raw.slice(owner[0].length);
  }
  const formatted = mcpKeyAuditDetailCore(action, raw);
  // If a branch could not parse the stripped payload, keep enough context to
  // make the raw detail human-readable and never drop the owner attribution.
  return ownerPrefix ? ownerPrefix + formatted : formatted;
}

function mcpKeyAuditDetailCore(action: string, raw: string): string {
  if (!raw) return "-";
  if (action === "mcp_key_create") {
    // detail = "name=... callerType=... callerName=... boundUid=<uid|none> keyPrefix=... allowedTools=<csv>"
    const m = raw.match(
      /^name=(.*?)\s+callerType=(\S+)\s+callerName=(.*?)\s+boundUid=(\S+)\s+keyPrefix=(\S+)\s+allowedTools=(.*)$/,
    );
    if (!m) return raw;
    const [, name, callerType, callerName, boundUid, keyPrefix, allowedTools] = m;
    return [
      `密钥 ${keyPrefix}（${name}）`,
      `调用方 ${mcpCallerTypeLabel(callerType)}/${callerName || "-"}`,
      boundUid && boundUid !== "none" ? `绑定 UID ${boundUid}` : "",
      `允许工具 ${allowedTools || "-"}`,
    ]
      .filter(Boolean)
      .join(" · ");
  }
  if (action === "mcp_key_update") {
    // detail = "fields=<changed csv>[ name=...][ allowedTools=...][ expiresAt=...]"；仅包含发生变化的字段。
    const fields = raw.match(/^fields=(\S*)/)?.[1] ?? "";
    const rest = raw.replace(/^fields=\S*\s*/, "");
    const name = rest.match(/(?:^|\s)name=(.*?)(?=\s+(?:allowedTools|expiresAt)=|$)/)?.[1]?.trim();
    const allowedTools = rest.match(/(?:^|\s)allowedTools=(.*?)(?=\s+(?:name|expiresAt)=|$)/)?.[1]?.trim();
    const expiresAt = rest.match(/(?:^|\s)expiresAt=(\S+)/)?.[1];
    const changed = fields
      .split(",")
      .filter(Boolean)
      .map((field) => MCP_UPDATE_FIELD_LABEL[field] ?? field)
      .join("、");
    const parts = [changed ? `修改策略（${changed}）` : "修改策略"];
    if (name) parts.push(`名称 ${name}`);
    if (allowedTools) parts.push(`允许工具 ${allowedTools}`);
    if (expiresAt) parts.push(`过期时间 ${expiresAt === "null" ? "永不过期" : formatTime(expiresAt)}`);
    return parts.length > 1 ? parts.join(" · ") : raw;
  }
  if (action === "mcp_key_disable" || action === "mcp_key_enable") {
    const m = raw.match(/^name=(.*?)\s+callerType=(\S+)\s+callerName=(.*?)\s+keyPrefix=(\S+)$/);
    if (!m) return raw;
    const [, name, callerType, callerName, keyPrefix] = m;
    const label = action === "mcp_key_disable" ? "禁用密钥" : "启用密钥";
    return `${label} ${keyPrefix}（${name}）· 调用方 ${mcpCallerTypeLabel(callerType)}/${callerName || "-"}`;
  }
  if (action === "mcp_key_revoke") {
    const m = raw.match(/^name=(.*?)\s+reason=(.*?)\s+keyPrefix=(\S+)$/);
    if (!m) return raw;
    const [, name, reason, keyPrefix] = m;
    const note = reason && reason !== "none" ? ` · 原因：${reason}` : "";
    return `吊销密钥 ${keyPrefix}（${name}）${note}`;
  }
  if (action === "mcp_key_rotate") {
    const m = raw.match(
      /^old=(\S+)\s+new=(\S+)\s+graceSeconds=(\d+)\s+name=(.*?)\s+keyPrefix=(\S+)$/,
    );
    if (!m) return raw;
    const [, oldId, newId, graceSeconds, name, keyPrefix] = m;
    return `轮换密钥 ${keyPrefix}（${name}）· 旧 ${oldId} → 新 ${newId} · 宽限期 ${graceSeconds} 秒`;
  }
  return raw;
}

/** 把后端 audit.detail 的原始串按 action 解释成审核员一眼能读懂的信息。 */
function prettyDetail(item: AuditItem): string {
  const raw = (item.detail ?? "").trim();
  switch (item.action) {
    case "ban":
      return raw ? `原因：${raw}` : "原因：-";
    case "unban":
    case "approve": {
      const reason = raw.match(/reason:\s*(.*)$/i)?.[1]?.trim();
      return reason && reason !== "(no reason given)" ? `原因：${reason}` : "原因：-";
    }
    case "preview_content": {
      const fileId = raw.match(/file_id=(\d+)/)?.[1];
      const mode = raw.match(/viewMode=(\w+)/)?.[1] ?? "";
      const name = raw.match(/file_name=(.+)$/)?.[1]?.trim();
      const parts = [
        name ? `文件：${name}` : fileId ? `文件 #${fileId}` : "",
        mode ? VIEW_MODE_LABEL[mode] ?? mode : "",
      ].filter(Boolean);
      return parts.length ? parts.join(" · ") : raw;
    }
    case "login": {
      const ip = raw.match(/ip=(\S+)/)?.[1];
      const ua = raw.match(/ua=(.*)$/)?.[1]?.trim();
      const client = ua ? uaSummary(ua) : "";
      return [ip ? `IP：${ip}` : "", client].filter(Boolean).join(" · ") || "登录";
    }
    case "logout": {
      const ip = raw.match(/ip=(\S+)/)?.[1];
      return ip ? `IP：${ip}` : "登出";
    }
    case "change_password":
      return "自助修改密码";
    case "login_failed":
    case "login_new_device":
    case "login_new_ip":
    case "session_device_mismatch":
    case "session_ip_mismatch": {
      const ip = raw.match(/ip=(\S+)/)?.[1];
      const device = raw.match(/device=(\w+)/)?.[1];
      const parts = [
        ip ? "IP：" + ip : "",
        device ? "设备：" + device : "",
      ].filter(Boolean);
      if (item.action === "login_failed") return "登录失败" + (parts.length ? " · " + parts.join(" · ") : "");
      if (item.action === "login_new_device") return "首次在该设备登录" + (parts.length ? " · " + parts.join(" · ") : "");
      if (item.action === "login_new_ip") return "首次在该 IP 登录" + (parts.length ? " · " + parts.join(" · ") : "");
      return (item.action === "session_device_mismatch" ? "会话设备不匹配，已强制退出" : "会话 IP 不匹配，已强制退出") +
        (parts.length ? " · " + parts.join(" · ") : "");
    }
    case "pay_grant": {
      // admin_audit detail = "days=.. tier=.. reason=.."
      const days = raw.match(/days=(\d+)/)?.[1];
      const tier = raw.match(/tier=(\w+)/)?.[1];
      const reason = raw.match(/reason=(.*)$/)?.[1]?.trim();
      return [
        days ? "补偿开通 " + days + " 天" : "补偿开通",
        tier ? "档位 " + tier : "",
        reason ? "原因：" + reason : "",
      ]
        .filter(Boolean)
        .join(" · ");
    }
    case "pay_refund_approve":
    case "pay_refund_reject": {
      const label = item.action === "pay_refund_approve" ? "退款复核通过" : "退款复核驳回";
      const reason = raw.match(/reason=(.*)$/)?.[1]?.trim();
      return reason ? label + " · 原因：" + reason : label;
    }
    case "account_create": {
      const username = raw.match(/username=(\S+)/)?.[1];
      const role = raw.match(/role=(\w+)/)?.[1];
      if (username) return "新建账户 " + username + (role ? "（" + role + "）" : "");
      return raw || "新建账户";
    }
    case "account_password_reset":
      return "重置账户密码" + (item.targetId ? " #" + item.targetId : "");
    case "account_delete":
      return "删除账户" + (item.targetId ? " #" + item.targetId : "");
    case "pay_product_create":
    case "pay_product_update":
    case "pay_product_disable":
    case "pay_product_delete":
      return productAuditDetail(item.action, raw);
    case "pay_ai_quota_update": {
      const after = raw.match(/after=(\{.*\})$/)?.[1];
      return after ? "更新会员 AI 额度 · " + after : raw || "更新会员 AI 额度";
    }
    case "pay_ai_quota_policy_update": {
      const after = raw.match(/after=(\{.*\})$/)?.[1];
      return after ? "更新会员 AI 策略 · " + after : raw || "更新会员 AI 策略";
    }
    case "pay_tier_resource_quota_update": {
      const after = raw.match(/after=(\{.*\})$/)?.[1];
      return after ? "更新云盘/沙箱额度 · " + after : raw || "更新云盘/沙箱额度";
    }
    case "pay_ai_quota_reset":
      return "恢复默认会员 AI 额度（V13 基线）";
    case "pay_ai_quota_policy_reset":
      return "恢复默认会员 AI 策略（V14 基线）";
    case "pay_tier_resource_quota_reset":
      return "恢复默认云盘/沙箱分档额度（V14 基线）";
    case "mcp_key_create":
    case "mcp_key_update":
    case "mcp_key_disable":
    case "mcp_key_enable":
    case "mcp_key_revoke":
    case "mcp_key_rotate":
      return mcpKeyAuditDetail(item.action, raw);
    case "sandbox.console.exec": {
      // detail = "lease_id=.. timeout=.. cmd=.."
      const cmd = raw.match(/cmd=([\s\S]*)$/)?.[1]?.trim();
      return cmd ? `命令：${cmd}` : raw || "-";
    }
    case "sandbox.package.install":
    case "sandbox.package.resolve":
    case "sandbox.package.rollback":
    case "sandbox.storage.workspace.purge":
    case "sandbox.storage.artifact.purge": {
      // detail = "kind=install job_id=.. note=.. specs=.." / "uid=.. before=.. reason=.."
      const reason = raw.match(/reason=(.*)$/)?.[1]?.trim();
      return reason && reason !== "(no reason given)" ? `原因：${reason}` : raw || "-";
    }
    default:
      return raw || "-";
  }
}

export default function Audit() {
  const { message } = AntApp.useApp();
  const navigate = useNavigate();
  const [fAction, setFAction] = useState("");
  const [fAdmin, setFAdmin] = useState("");
  const [applied, setApplied] = useState<{ action?: string; admin?: string }>({});
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [items, setItems] = useState<AuditItem[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [reloadToken, setReloadToken] = useState(0);

  const query = () => {
    setApplied({ action: fAction || undefined, admin: fAdmin.trim() || undefined });
    setPage(1);
  };

  const reset = () => {
    setFAction("");
    setFAdmin("");
    setApplied({});
    setPage(1);
  };

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    api
      .audit({ ...applied, page, pageSize })
      .then((res) => {
        if (cancelled) return;
        setItems(res.items ?? []);
        setTotal(res.total ?? res.items?.length ?? 0);
      })
      .catch((err: unknown) => {
        if (!cancelled) message.error(err instanceof Error ? err.message : "加载审计日志失败");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [applied, page, pageSize, reloadToken, message]);

  const columns: ColumnsType<AuditItem> = [
    { title: "时间", dataIndex: "createdAt", width: 170, render: (v: string | null) => formatTime(v) },
    {
      title: "操作",
      dataIndex: "action",
      width: 120,
      render: (v: string) => {
        const meta = ACTION_META[v];
        return <Tag color={meta?.color ?? "default"}>{meta?.label ?? v}</Tag>;
      },
    },
    { title: "管理员", dataIndex: "admin", width: 130, ellipsis: true },
    { title: "来源 IP", dataIndex: "clientIp", width: 160, render: (value: string) => value || "未记录" },
    {
      title: "目标",
      key: "target",
      width: 130,
      render: (_, r) => {
        if (r.targetType === "share" && r.targetId) {
          const id = Number(r.targetId);
          return Number.isInteger(id) && id > 0 ? (
            <Tooltip title="打开该分享详情">
              <Button type="link" size="small" style={{ paddingInline: 0 }} onClick={() => navigate(`/shares?share=${id}`)}>
                分享 #{id}
              </Button>
            </Tooltip>
          ) : (
            `分享 #${r.targetId}`
          );
        }
        if (r.targetType === "admin_user" && r.targetId) return "账户 #" + r.targetId;
        if (r.targetType === "pay_refund" && r.targetId) {
          const orderNo = r.targetId;
          return (
            <Tooltip title="打开该订单详情">
              <Button
                type="link"
                size="small"
                style={{ paddingInline: 0 }}
                onClick={() => navigate("/pay/orders/" + encodeURIComponent(orderNo))}
              >
                退款单 {orderNo}
              </Button>
            </Tooltip>
          );
        }
        if (r.targetType === "membership" && r.targetId) {
          const uid = r.targetId;
          return (
            <Tooltip title="查看该用户会员态">
              <Button
                type="link"
                size="small"
                style={{ paddingInline: 0 }}
                onClick={() => navigate("/pay/memberships?uid=" + encodeURIComponent(uid))}
              >
                会员 #{uid}
              </Button>
            </Tooltip>
          );
        }
        if (r.targetType === "mcp_key" && r.targetId) {
          return (
            <Tooltip title={r.targetId} placement="topLeft">
              <span style={{ wordBreak: "break-all" }}>MCP 密钥 {r.targetId}</span>
            </Tooltip>
          );
        }
        if (r.targetType || r.targetId) {
          const typeLabel = TARGET_TYPE_LABEL[r.targetType ?? ""] ?? r.targetType ?? "-";
          return typeLabel + "#" + (r.targetId ?? "-");
        }
        return "-";
      },
    },
    {
      title: "详情",
      key: "detail",
      render: (_, r) => {
        const pretty = prettyDetail(r);
        const raw = (r.detail ?? "").trim();
        return (
          <Tooltip title={raw && raw !== pretty ? raw : undefined} placement="topLeft">
            <span>{pretty}</span>
          </Tooltip>
        );
      },
    },
    { title: "ID", dataIndex: "id", width: 80, align: "right" },
  ];

  return (
    <div>
      <InfoNotice
        persistKey="audit-intro"
        style={{ marginBottom: 16 }}
        message="审核操作、内容预览、支付运营（补偿开通/退款复核）、账户管理、MCP 密钥管理、登录与改密都会记入本日志；点击「分享 #ID」「会员 #UID」可直接打开对应详情。"
      />
      <Space wrap style={{ marginBottom: 16 }}>
        <Select
          value={fAction}
          onChange={setFAction}
          style={{ width: 160 }}
          options={ACTION_OPTIONS}
        />
        <Input
          allowClear
          placeholder="管理员用户名（精确匹配）"
          value={fAdmin}
          onChange={(e) => setFAdmin(e.target.value)}
          onPressEnter={query}
          style={{ width: 200 }}
        />
        <Button type="primary" onClick={query}>
          查询
        </Button>
        <Button onClick={reset}>重置</Button>
        <Button icon={<ReloadOutlined />} onClick={() => setReloadToken((t) => t + 1)} />
      </Space>

      <Table<AuditItem>
        rowKey="id"
        columns={columns}
        dataSource={items}
        loading={loading}
        scroll={{ x: 1000 }}
        locale={{ emptyText: "暂无审核记录" }}
        pagination={{
          current: page,
          pageSize,
          total,
          showSizeChanger: true,
          pageSizeOptions: [10, 20, 50, 100],
          showTotal: (t) => `共 ${t} 条`,
          onChange: (p, ps) => {
            setPage(p);
            setPageSize(ps);
          },
        }}
      />
    </div>
  );
}
