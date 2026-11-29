// 沙箱构建日志查看器（resolve/install 任务共用）。
//
// 只读展示：统一剥离 ANSI 转义序列、按终端方式折叠 \r 覆盖行，避免 pip/构建器
// 输出的颜色控制码和进度条把日志渲染成乱码；超长行 word-break 折行。
// 滚动策略：用户停留在底部附近（<=40px）时新日志自动跟到底部；否则保持阅读
// 位置并显示「跳到最新」按钮，不打断正在阅读的历史输出。
// header 展示任务状态/阶段/构建 ID/耗时，并提供复制（clipboard + 兼容回退）
// 与 .log 下载（Blob URL）；viewer 只读，不改变任何权限语义。

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { App as AntApp, Button, Space, Spin, Tag, Tooltip, Typography } from "antd";
import { ArrowDownOutlined, CopyOutlined, DownloadOutlined } from "@ant-design/icons";
import { statusTag } from "./common";

/** 任务终态：终态后不再有 live 日志，空日志直接显示空态而非 loading。 */
const TERMINAL_STATUS = new Set(["published", "failed"]);

/** 距底部多少像素以内视为"跟随最新"。 */
const BOTTOM_THRESHOLD = 40;

/** 常见 ANSI 转义序列（CSI/OSC，等价 ansi-regex 的模式）。 */
const ANSI_PATTERN =
  /[\u001B\u009B][[\]()#;?]*(?:(?:(?:(?:;[-a-zA-Z\d\/#&.:=?%@~_]+)*|[a-zA-Z\d]+(?:;[-a-zA-Z\d\/#&.:=?%@~_]*)*)?\u0007)|(?:(?:\d{1,4}(?:;\d{0,4})*)?[\dA-PR-TZcf-nq-uy=><~]))/g;

/** 剥离 ANSI 并折叠 \r 覆盖行（只保留最后一段，贴近终端最终显示效果）。 */
export function cleanPackageLog(raw: string): string {
  const withoutAnsi = raw.replace(ANSI_PATTERN, "");
  return withoutAnsi
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => {
      const idx = line.lastIndexOf("\r");
      return idx >= 0 ? line.slice(idx + 1) : line;
    })
    .join("\n");
}

/** 毫秒 → 人类可读耗时。 */
function formatElapsed(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds} 秒`;
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours} 时 ${String(minutes).padStart(2, "0")} 分`;
  return `${minutes} 分 ${String(seconds).padStart(2, "0")} 秒`;
}

function shortId(id: string): string {
  return id.length > 18 ? id.slice(0, 8) + "…" + id.slice(-6) : id;
}

/** 复制文本：优先 navigator.clipboard，非安全上下文/失败时回退 execCommand。 */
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

export interface PackageLogViewProps {
  /** 原始日志（可含 ANSI 转义序列）。 */
  log?: string | null;
  /** 任务状态：queued / resolving / installing / published / failed。 */
  status?: string;
  /** 阶段文本（控制层 stage）。 */
  stage?: string;
  /** 构建/任务 ID（header 展示，下载文件名也用它）。 */
  jobId?: string;
  createdAt?: string | null;
  startedAt?: string | null;
  finishedAt?: string | null;
  /** 标题，默认「构建日志」。 */
  title?: string;
  /** 显式指定"等待首条日志"的 loading；缺省按状态推断（未终态 = 加载中）。 */
  loading?: boolean;
  /** 日志区域最大高度，默认 360。 */
  maxHeight?: number;
  /** 空态文案。 */
  emptyText?: string;
}

/**
 * 只读构建日志查看器：ANSI 清洗 + 智能自动滚动 + sticky header（状态/阶段/
 * 构建 ID/耗时/复制/下载）。被 JobProgress 与任务详情抽屉共用。
 */
export default function PackageLogView({
  log,
  status,
  stage,
  jobId,
  createdAt,
  startedAt,
  finishedAt,
  title = "构建日志",
  loading,
  maxHeight = 360,
  emptyText = "暂无日志输出",
}: PackageLogViewProps) {
  const { message } = AntApp.useApp();
  const text = useMemo(() => cleanPackageLog(log ?? ""), [log]);
  const hasText = text.length > 0;
  const running = status ? !TERMINAL_STATUS.has(status) : false;
  const waiting = loading ?? (running && !hasText);

  const preRef = useRef<HTMLPreElement | null>(null);
  const stickToBottom = useRef(true);
  const [atBottom, setAtBottom] = useState(true);

  // 运行中每秒刷新 elapsed，不依赖父组件轮询节奏。
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [running]);

  // 新日志到达：仅在用户贴近底部时跟随；否则保持位置并露出「跳到最新」。
  useLayoutEffect(() => {
    const el = preRef.current;
    if (!el) return;
    if (stickToBottom.current) {
      el.scrollTop = el.scrollHeight;
      setAtBottom(true);
    } else {
      setAtBottom(false);
    }
  }, [text]);

  const handleScroll = useCallback(() => {
    const el = preRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distance <= BOTTOM_THRESHOLD;
    stickToBottom.current = nearBottom;
    setAtBottom(nearBottom);
  }, []);

  const jumpToLatest = useCallback(() => {
    const el = preRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    stickToBottom.current = true;
    setAtBottom(true);
  }, []);

  const handleCopy = useCallback(async () => {
    const ok = await copyToClipboard(text);
    if (ok) message.success("日志已复制");
    else message.error("复制失败，请手动选择日志文本复制");
  }, [message, text]);

  const handleDownload = useCallback(() => {
    try {
      const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      const base = (jobId || "package-build").replace(/[^A-Za-z0-9._-]+/g, "-");
      anchor.download = `${base}.log`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch {
      message.error("下载日志失败");
    }
  }, [jobId, message, text]);

  const elapsed = useMemo(() => {
    const startIso = startedAt || createdAt;
    if (!startIso) return null;
    const start = Date.parse(startIso);
    if (!Number.isFinite(start)) return null;
    const end = finishedAt ? Date.parse(finishedAt) : running ? now : Date.now();
    if (!Number.isFinite(end) || end < start) return null;
    return end - start;
  }, [createdAt, finishedAt, now, running, startedAt]);

  return (
    <div
      style={{
        border: "1px solid #e5e5ea",
        borderRadius: 10,
        background: "#ffffff",
      }}
    >
      <div
        style={{
          position: "sticky",
          top: 0,
          zIndex: 2,
          display: "flex",
          alignItems: "center",
          flexWrap: "wrap",
          gap: 8,
          padding: "8px 12px",
          background: "#ffffff",
          borderRadius: "10px 10px 0 0",
          borderBottom: "1px solid #e5e5ea",
        }}
      >
        <Space size={6} wrap style={{ flex: 1, minWidth: 220 }}>
          <Typography.Text strong style={{ fontSize: 12 }}>
            {title}
          </Typography.Text>
          {status ? statusTag(status) : null}
          {stage ? (
            <Tag color="blue" style={{ marginInlineEnd: 0 }}>
              {stage}
            </Tag>
          ) : null}
          {jobId ? (
            <span style={{ fontSize: 12, color: "#6e6e73" }}>
              构建{" "}
              <Tooltip title={jobId}>
                <Typography.Text code style={{ fontSize: 12 }}>
                  {shortId(jobId)}
                </Typography.Text>
              </Tooltip>
            </span>
          ) : null}
          {elapsed !== null ? (
            <span style={{ fontSize: 12, color: "#86868b" }}>耗时 {formatElapsed(elapsed)}</span>
          ) : null}
        </Space>
        <Space size={4}>
          {hasText && !atBottom ? (
            <Button size="small" type="primary" ghost icon={<ArrowDownOutlined />} onClick={jumpToLatest}>
              跳到最新
            </Button>
          ) : null}
          <Button
            size="small"
            icon={<CopyOutlined />}
            title="复制全部日志"
            disabled={!hasText}
            onClick={() => void handleCopy()}
          >
            复制
          </Button>
          <Button
            size="small"
            icon={<DownloadOutlined />}
            title="下载 .log 文件"
            disabled={!hasText}
            onClick={handleDownload}
          >
            下载
          </Button>
        </Space>
      </div>
      {!hasText && waiting ? (
        <div
          style={{
            display: "grid",
            placeItems: "center",
            gap: 8,
            padding: "32px 12px",
            background: "#f5f5f7",
            borderRadius: "0 0 10px 10px",
            color: "#6e6e73",
            fontSize: 12,
          }}
        >
          <Spin size="small" />
          <span>构建日志加载中…</span>
        </div>
      ) : !hasText ? (
        <div
          style={{
            padding: "32px 12px",
            textAlign: "center",
            background: "#f5f5f7",
            borderRadius: "0 0 10px 10px",
            color: "#86868b",
            fontSize: 12,
          }}
        >
          {emptyText}
        </div>
      ) : (
        <pre
          ref={preRef}
          onScroll={handleScroll}
          style={{
            boxSizing: "border-box",
            width: "100%",
            maxHeight,
            margin: 0,
            overflow: "auto",
            padding: 12,
            background: "#f5f5f7",
            borderRadius: "0 0 10px 10px",
            color: "#1d1d1f",
            fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, 'Liberation Mono', monospace",
            fontSize: 12,
            lineHeight: 1.6,
            whiteSpace: "pre-wrap",
            wordBreak: "break-word",
            tabSize: 4,
          }}
        >
          {text}
        </pre>
      )}
    </div>
  );
}
