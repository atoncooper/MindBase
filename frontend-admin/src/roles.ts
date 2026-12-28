import type { AdminRole } from "./api/types";

export interface RoleMeta {
  /** 中文显示名 */
  label: string;
  /** 英文角色值，便于与后端/审计对齐 */
  code: AdminRole;
  color: string;
  description: string;
  /** 该角色拥有的写权限范围；未列出的模块均为只读 */
  scope: string[];
}

export const ROLE_META: Record<AdminRole, RoleMeta> = {
  admin: {
    label: "超级管理员",
    code: "admin",
    color: "blue",
    description: "唯一的最高权限管理员，拥有全部读写权限，并可管理其他控制台账户与角色。",
    scope: [
      "分享审核（封杀 / 解封 / 放行）与受控内容预览",
      "支付运营：SKU、会员额度、补偿开通、退款复核",
      "沙箱运维：取消执行、回收租约、终端、依赖与存储清理",
      "MCP Key 创建 / 编辑 / 启停 / 轮换 / 吊销",
      "控制台账户、角色与权限管理",
      "查看全部只读页面与审计日志",
    ],
  },
  moderator: {
    label: "内容审核员",
    code: "moderator",
    color: "cyan",
    description: "负责分享内容审核与受控预览；其它模块只读。",
    scope: ["分享审核：封杀 / 解封 / 放行", "受控内容预览（每次查看留审计）", "其它模块只读"],
  },
  pay_operator: {
    label: "支付运营",
    code: "pay_operator",
    color: "gold",
    description: "负责支付运营配置与资金复核；不能管理控制台账户。",
    scope: [
      "SKU 目录：新建 / 改价 / 上下架 / 删除",
      "会员额度：AI 额度方案、AI 策略、云盘/沙箱分档额度（含恢复默认）",
      "会员补偿开通",
      "退款复核",
      "其它模块只读",
    ],
  },
  sandbox_operator: {
    label: "沙箱运维",
    code: "sandbox_operator",
    color: "geekblue",
    description: "负责沙箱控制层写操作；其它模块只读。",
    scope: [
      "取消执行 / 强制回收租约",
      "运维终端执行命令",
      "依赖解析 / 安装 / 回滚",
      "工作区与产物清理",
      "其它模块只读",
    ],
  },
  mcp_operator: {
    label: "MCP Key 管理",
    code: "mcp_operator",
    color: "purple",
    description: "负责 MCP 访问密钥生命周期；其它模块只读。",
    scope: [
      "创建 / 编辑 / 启用 / 禁用 MCP Key",
      "轮换与吊销 MCP Key",
      "查看 MCP Key 列表与使用情况",
      "其它模块只读",
    ],
  },
  viewer: {
    label: "普通管理员（只读）",
    code: "viewer",
    color: "default",
    description: "只读访问后台，可修改自己的资料和密码；业务写权限由模块管理员承担。",
    scope: ["查看分享 / 用户 / 沙箱 / 支付 / 会员额度 / 审计日志", "修改自己的资料和密码", "不能写业务数据或管理其他账户"],
  },
};

/** 账户表单 / 筛选中的角色顺序（权限从高到低，viewer 兜底）。 */
export const ROLE_ORDER: AdminRole[] = [
  "admin",
  "moderator",
  "pay_operator",
  "sandbox_operator",
  "mcp_operator",
  "viewer",
];

export const ROLE_OPTIONS: { value: AdminRole; label: string }[] = ROLE_ORDER.map((value) => ({
  value,
  label: `${ROLE_META[value].label}（${value}）`,
}));

/** 当前登录角色（未加载时按最低权限只读处理）。 */
export function normalizeRole(role: string | undefined | null): AdminRole {
  return role && role in ROLE_META ? (role as AdminRole) : "viewer";
}

/** 权限判定：前端只做按钮/菜单显隐，真正的拦截由 app-admin 路由中间件负责。 */
export const canManageAccounts = (role?: string | null): boolean => normalizeRole(role) === "admin";

export const canModerateShares = (role?: string | null): boolean => {
  const r = normalizeRole(role);
  return r === "admin" || r === "moderator";
};

export const canManagePay = (role?: string | null): boolean => {
  const r = normalizeRole(role);
  return r === "admin" || r === "pay_operator";
};

export const canManageSandbox = (role?: string | null): boolean => {
  const r = normalizeRole(role);
  return r === "admin" || r === "sandbox_operator";
};

export const canManageMcpKeys = (role?: string | null): boolean => {
  const r = normalizeRole(role);
  return r === "admin" || r === "mcp_operator";
};

/** 账户页“角色权限矩阵”：每项能力对应的可执行角色。 */
export const ROLE_CAPABILITIES: { key: string; label: string; roles: AdminRole[] }[] = [
  { key: "read", label: "后台只读浏览 / 审计", roles: [...ROLE_ORDER] },
  { key: "moderate", label: "分享审核与受控预览", roles: ["admin", "moderator"] },
  { key: "pay", label: "SKU / 会员额度 / 补偿 / 退款", roles: ["admin", "pay_operator"] },
  { key: "sandbox", label: "沙箱取消 / 回收 / 终端 / 清理", roles: ["admin", "sandbox_operator"] },
  { key: "mcp", label: "MCP Key 创建 / 轮换 / 吊销", roles: ["admin", "mcp_operator"] },
  { key: "accounts", label: "控制台账户与角色管理", roles: ["admin"] },
];
