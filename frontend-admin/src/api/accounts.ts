// 控制台账户管理（企业版）：邀请激活 / 直接设密码、状态机、会话吊销、审计。
// 组件禁止直接 fetch：统一经 client.ts 的 request / post / qs 发起请求。
import { post, qs, request } from "./client";
import type { AdminRole } from "./types";

/** 账户状态：active 正常 / invited 待激活 / disabled 已禁用 / locked 已锁定（失败次数过多） */
export type ConsoleUserStatus = "active" | "invited" | "disabled" | "locked";

/** 可主动设置的状态（锁定由失败登录触发，只能通过 unlock 解除） */
export type ConsoleUserTargetStatus = "active" | "disabled";

/** GET /api/console/users 的列表项（username ASC，后端不分页） */
export interface ConsoleUserItem {
  id: number;
  username: string;
  displayName: string | null;
  email: string | null;
  phone: string | null;
  department: string | null;
  title: string | null;
  role: AdminRole;
  status: ConsoleUserStatus;
  mustChangePassword: boolean;
  failedLogins: number;
  lockedUntil: string | null;
  lastLoginAt: string | null;
  lastLoginIp: string | null;
  createdAt: string | null;
  createdBy: string | null;
  invitePending: boolean;
  inviteExpiresAt: string | null;
  remark: string | null;
}

/** POST /api/console/users —— mode=invite 生成激活链接，mode=password 直接设密码 */
export interface ConsoleUserCreateBody {
  username: string;
  displayName: string;
  email?: string;
  phone?: string;
  department?: string;
  title?: string;
  role: AdminRole;
  mode: "invite" | "password";
  /** 仅 mode=password 使用（≥10 位，且覆盖 4 类字符中的至少 3 类） */
  password?: string;
  remark?: string;
}

/** POST /api/console/users 的邀请模式响应 */
export interface ConsoleUserInviteResult {
  id: number;
  username: string;
  role: AdminRole;
  status: ConsoleUserStatus;
  /** 相对路径（如 /activate?token=xxx）；页面展示时补全为完整 URL */
  activationPath: string;
  expiresAt: string | null;
}

/** POST /api/console/users 的直接设密码模式响应 */
export interface ConsoleUserPasswordResult {
  id: number;
  username: string;
  role: AdminRole;
  status: ConsoleUserStatus;
}

export type ConsoleUserCreateResult = ConsoleUserInviteResult | ConsoleUserPasswordResult;

/** 判定创建响应是否为邀请模式（带 activationPath） */
export function isInviteResult(result: ConsoleUserCreateResult): result is ConsoleUserInviteResult {
  return typeof (result as ConsoleUserInviteResult).activationPath === "string";
}

/** PATCH /api/console/users/:id —— 档案与角色（用户名不可改） */
export interface ConsoleUserUpdateBody {
  displayName?: string;
  email?: string;
  phone?: string;
  department?: string;
  title?: string;
  role?: AdminRole;
  remark?: string;
}

export interface ConsoleUserMutationResult {
  ok?: boolean;
  id?: number;
}

/** 公开激活（无需登录会话）：GET /api/activate?token=... */
export interface ActivationInfo {
  username: string;
  displayName: string | null;
  email: string | null;
  role: AdminRole;
  expiresAt: string | null;
}

export const accountsApi = {
  /** 列表（username ASC，后端不分页；筛选在前端完成） */
  list: () => request<{ items: ConsoleUserItem[] }>("/api/console/users"),

  /** 新建账户：邀请激活（默认）或直接设密码；409 = 用户名已存在 */
  create: (body: ConsoleUserCreateBody) =>
    post<ConsoleUserCreateResult>("/api/console/users", body),

  /** 编辑档案 / 角色 */
  update: (id: number, body: ConsoleUserUpdateBody) =>
    request<ConsoleUserMutationResult>(`/api/console/users/${id}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),

  /** 启用 / 禁用（禁用原因会记入审计；后端拦截禁用自己 / 最后一个管理员） */
  setStatus: (id: number, status: ConsoleUserTargetStatus, reason?: string) =>
    post<ConsoleUserMutationResult>(`/api/console/users/${id}/status`, {
      status,
      reason: reason || undefined,
    }),

  /** 解除失败登录锁定 */
  unlock: (id: number) => post<ConsoleUserMutationResult>(`/api/console/users/${id}/unlock`),

  /** 重新生成邀请激活链接（响应同邀请模式） */
  invite: (id: number) => post<ConsoleUserInviteResult>(`/api/console/users/${id}/invite`),

  /** 撤销该账户的全部会话 */
  revokeSessions: (id: number) =>
    post<ConsoleUserMutationResult>(`/api/console/users/${id}/sessions`),

  /** 重置密码：后端置 must_change_password=true 并删除该账户所有会话 */
  resetPassword: (id: number, password: string) =>
    post<ConsoleUserMutationResult>(`/api/console/users/${id}/password`, { password }),

  /** 删除账户：后端拦截删除自己 / 最后一个 admin，并删除其会话 */
  remove: (id: number) =>
    request<ConsoleUserMutationResult>(`/api/console/users/${id}`, { method: "DELETE" }),
};

/** 公开激活端点（不需要登录态；不经过 AuthGuard） */
export const activationApi = {
  /** 校验令牌并获取账户信息（无效 / 过期由后端返回错误 detail） */
  validate: (token: string) => request<ActivationInfo>(`/api/activate${qs({ token })}`),

  /** 设置密码完成激活（成功后该账户可直接登录） */
  activate: (token: string, password: string) =>
    post<ConsoleUserMutationResult>("/api/activate", { token, password }),
};
