// 沙箱「依赖管理 / 存储管理」两个新 Tab 的共用小工具。
//
// 与 pages/Sandbox.tsx 保持同一套风格：antd 实色 surface、无渐变/玻璃拟态；
// viewer 的写操作一律包在 AdminGate 里禁用（后端仍是 403 的最终防线）。

import type { ReactNode } from "react";
import { Tag, Tooltip } from "antd";
import { ApiError } from "../../api/client";

/** 错误文案：client 已把 {detail} 转成 ApiError.message。 */
export function errText(err: unknown, fallback: string): string {
  if (err instanceof ApiError) return err.message || fallback;
  return err instanceof Error && err.message ? err.message : fallback;
}

/** 后端 HTTP 状态（非 ApiError 视为 0）。 */
export function errStatus(err: unknown): number {
  return err instanceof ApiError ? err.status : 0;
}

/**
 * 依赖管理功能是否"上游未启用"：app-sandbox 尚未实现 /packages 路由时，
 * 代理会返回 404（路由不存在）或 502/503（管理面不可用），页面降级为空态。
 */
export function isFeatureUnavailable(err: unknown): boolean {
  const status = errStatus(err);
  return status === 404 || status === 502 || status === 503;
}

/** viewer 下把写操作包成禁用态 + 提示；admin 原样渲染。 */
export function AdminGate({ isAdmin, children }: { isAdmin: boolean; children: ReactNode }) {
  if (isAdmin) return <>{children}</>;
  return (
    <Tooltip title="需要 admin 角色">
      <span style={{ display: "inline-block" }}>{children}</span>
    </Tooltip>
  );
}

/** 构建任务状态（resolve/install 共用）。 */
const JOB_STATUS: Record<string, { label: string; color: string }> = {
  queued: { label: "排队中", color: "gold" },
  resolving: { label: "解析中", color: "processing" },
  installing: { label: "构建中", color: "processing" },
  published: { label: "已生效", color: "green" },
  failed: { label: "失败", color: "red" },
};

/** 构建任务状态 Tag（未知状态原样显示）。 */
export function statusTag(status: string | undefined) {
  const meta = status ? JOB_STATUS[status] : undefined;
  return <Tag color={meta?.color ?? "default"}>{meta?.label ?? status ?? "-"}</Tag>;
}

/** 秒 → "N 天" / "N 小时"（保留策略卡片用）。 */
export function formatSeconds(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return "-";
  if (seconds >= 86400) return `${Number((seconds / 86400).toFixed(1))} 天`;
  if (seconds >= 3600) return `${Number((seconds / 3600).toFixed(1))} 小时`;
  if (seconds >= 60) return `${Math.round(seconds / 60)} 分钟`;
  return `${Math.round(seconds)} 秒`;
}
