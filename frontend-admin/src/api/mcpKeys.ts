// MCP API Key 管理：密钥清单、签发、策略维护、启停、轮换与吊销。
// 组件禁止直接 fetch：统一经 client.ts 的 request / post / qs 发起请求。
import { post, qs, request } from "./client";

/** 调用方类型：service 内部服务 / external 外部客户端（绑定固定 UID）/ third_party 第三方服务（按请求 X-Uid 代表用户）。 */
export type McpCallerType = "service" | "external" | "third_party";

/** 密钥状态：active 启用 / disabled 禁用 / revoked 已吊销（终态）。 */
export type McpKeyStatus = "active" | "disabled" | "revoked";

/** 内容域 MCP 工具（创建 / 编辑密钥时的可选范围，与 app-content-mcp 工具面一致）。 */
export const MCP_TOOL_GROUPS: ReadonlyArray<{ key: string; label: string; tools: readonly string[] }> = [
  {
    key: "board",
    label: "白板（board）",
    tools: ["list_boards", "get_board", "create_board", "update_board", "delete_board", "pin_board"],
  },
  {
    key: "note",
    label: "笔记（note）",
    tools: ["save_note", "list_notes", "get_note", "update_note"],
  },
  {
    key: "quiz",
    label: "测验（quiz）",
    tools: ["save_quiz", "save_grading"],
  },
];

/** 已知 MCP 工具名（扁平列表，供工具筛选与选择器使用）。 */
export const MCP_KNOWN_TOOLS: readonly string[] = MCP_TOOL_GROUPS.flatMap((group) => [...group.tools]);

/** GET /api/mcp-keys 的列表项（camelCase，与 app-admin 契约一致）。 */
export interface McpKey {
  keyId: string;
  name: string;
  callerType: McpCallerType;
  callerName: string;
  /** 仅前缀，用于识别；完整明文只在创建 / 轮换成功时返回一次。 */
  keyPrefix: string;
  allowedTools: string[];
  /** external 调用方绑定的用户 UID（字符串，避免大整数精度丢失）；service / third_party 为 null。 */
  boundUid: string | null;
  status: McpKeyStatus;
  expiresAt: string | null;
  /** 轮换来源的旧 keyId；非轮换生成则为 null。 */
  rotatedFrom: string | null;
  lastUsedAt: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  revokedAt: string | null;
}

/** GET /api/mcp-keys 的筛选参数（服务端筛选）。 */
export interface McpKeyListParams {
  callerType?: McpCallerType;
  status?: McpKeyStatus;
  tool?: string;
  q?: string;
}

/** POST /api/mcp-keys 请求体（admin）。 */
export interface McpKeyCreateBody {
  name: string;
  callerType: McpCallerType;
  /** service 必填；external 可省略，由服务端取默认值。 */
  callerName?: string;
  allowedTools: string[];
  /** external 必填：正整数 UID 字符串（避免大整数精度丢失）；service 不提交。 */
  boundUid?: string;
  expiresAt?: string;
}

/** PATCH /api/mcp-keys/:keyId 请求体：expiresAt 传空字符串表示清除，省略表示保持原值。 */
export interface McpKeyUpdateBody {
  name?: string;
  allowedTools?: string[];
  expiresAt?: string;
}

/** POST /api/mcp-keys 响应：secret 为一次性明文，仅本次返回。 */
export interface McpKeyCreateResult {
  key: McpKey;
  secret: string;
}

/** POST /api/mcp-keys/:keyId/rotate 响应：新密钥明文 + 旧密钥最新状态。 */
export interface McpKeyRotateResult {
  key: McpKey;
  secret: string;
  /** 旧密钥的最新状态（宽限期结束时间见其 expiresAt）。 */
  oldKey: McpKey;
}

/** update / disable / enable / revoke 响应：更新后的密钥行。 */
export interface McpKeyMutationResult {
  key: McpKey;
}

function keyPath(keyId: string): string {
  return `/api/mcp-keys/${encodeURIComponent(keyId)}`;
}

export const mcpKeysApi = {
  /** 列表（服务端筛选；viewer 可读；后端不分页）。 */
  list: (params: McpKeyListParams = {}) =>
    request<{ items: McpKey[] }>(`/api/mcp-keys${qs({ ...params })}`),

  /** 签发新密钥（admin）：响应携带一次性明文 secret。 */
  create: (body: McpKeyCreateBody) => post<McpKeyCreateResult>("/api/mcp-keys", body),

  /** 编辑策略（admin）：name / allowedTools / expiresAt；响应为更新后的密钥行，页面以重新拉取列表为准。 */
  update: (keyId: string, body: McpKeyUpdateBody) =>
    request<McpKeyMutationResult>(keyPath(keyId), {
      method: "PATCH",
      body: JSON.stringify(body),
    }),

  /** 禁用（admin）：active -> disabled，可再次启用。 */
  disable: (keyId: string) => post<McpKeyMutationResult>(`${keyPath(keyId)}/disable`),

  /** 启用（admin）：disabled -> active（对已启用密钥幂等）。 */
  enable: (keyId: string) => post<McpKeyMutationResult>(`${keyPath(keyId)}/enable`),

  /** 吊销（admin）：不可恢复；可选原因记入审计。 */
  revoke: (keyId: string, reason?: string) =>
    post<McpKeyMutationResult>(`${keyPath(keyId)}/revoke`, { reason: reason || undefined }),

  /** 轮换（admin）：签发新密钥并返回一次性明文；旧密钥按宽限期逐步失效。 */
  rotate: (keyId: string, graceSeconds?: number) =>
    post<McpKeyRotateResult>(`${keyPath(keyId)}/rotate`, {
      graceSeconds: graceSeconds === undefined ? undefined : graceSeconds,
    }),
};
