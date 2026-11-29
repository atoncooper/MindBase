// 沙箱「运维终端」Tab（ADMIN ONLY）。
//
// 真正的交互式终端：使用 xterm.js 在同一个终端视图里输入/回显/光标/滚动历史，
// 不再有独立的输入框。每条命令仍是一次 POST（无 PTY），前端负责行编辑、prompt、
// 历史与 Ctrl+C 中断；命令在用户沙箱内以 admin 身份执行，app-admin 与沙箱控制层
// 双审计，仅在租约有效期内可用。
//
// 体验对齐 Xshell：持久 cwd（提示符 root@sandbox:/path$）、ll/la/l 别名、↑↓ 历史、
// Ctrl+L 清屏、Ctrl+C 中断当前命令、ANSI 颜色直接由 xterm 渲染、复制/下载 transcript。

import { useCallback, useEffect, useRef, useState } from "react";
import {
  Alert,
  App as AntApp,
  Button,
  Card,
  Empty,
  List,
  Select,
  Space,
  Tag,
  Tooltip,
  Typography,
} from "antd";
import {
  ClearOutlined,
  CompressOutlined,
  CopyOutlined,
  DisconnectOutlined,
  DownloadOutlined,
  ExpandOutlined,
  ReloadOutlined,
} from "@ant-design/icons";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { ApiError } from "../../api/client";
import {
  sandboxApi,
  type SandboxConsoleExecResult,
  type SandboxConsoleTarget,
} from "../../api/sandbox";
import { formatTime } from "../../components/format";

const ESC = String.fromCharCode(27);
const CR = String.fromCharCode(13);
const LF = String.fromCharCode(10);
const CRLF = CR + LF;
const BACKSPACE = String.fromCharCode(127);
const CTRL_C = String.fromCharCode(3);
const CTRL_L = String.fromCharCode(12);
const CTRL_U = String.fromCharCode(21);
const PROMPT_COLOR = ESC + "[38;5;117m";
const RESET = ESC + "[0m";
const DIM = ESC + "[90m";
const RED = ESC + "[31m";
const YELLOW = ESC + "[33m";
const GREEN = ESC + "[32m";
const HISTORY_KEY = "mindbase.sandbox.console.history";
const HISTORY_LIMIT = 100;

const TIMEOUT_OPTIONS = [5, 10, 15, 20, 30].map((seconds) => ({
  value: seconds,
  label: seconds + " 秒",
}));

const QUICK_COMMANDS = [
  "ll /workspace",
  "ls -la /workspace",
  "pwd",
  "ps aux",
  "df -h",
  "free -m",
  "pip list",
  "cat /etc/os-release",
];

const LEASE_STATE: Record<string, { label: string; color: string }> = {
  ready: { label: "就绪", color: "green" },
  idle: { label: "空闲", color: "cyan" },
  busy: { label: "忙碌", color: "geekblue" },
};

function promptText(cwd: string): string {
  return "root@sandbox:" + (cwd || "/workspace") + "$ ";
}

/** 把普通文本转换为 xterm 需要的 CRLF（保留 ANSI 转义）。 */
function toTerminalText(text: string): string {
  return text.split(CR + LF).join(LF).split(LF).join(CRLF);
}

function loadHistory(): string[] {
  try {
    const raw = localStorage.getItem(HISTORY_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string").slice(-HISTORY_LIMIT)
      : [];
  } catch {
    return [];
  }
}

function saveHistory(history: string[]): void {
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(history.slice(-HISTORY_LIMIT)));
  } catch {
    // 私有模式/配额满忽略：历史只是便利功能。
  }
}

function errText(err: unknown, fallback: string): string {
  if (err instanceof ApiError) return err.message || fallback;
  return err instanceof Error && err.message ? err.message : fallback;
}

function shortId(id: string): string {
  if (!id) return "-";
  return id.length > 12 ? id.slice(0, 8) + "..." : id;
}

function uidText(uid: number | string): string {
  return String(uid);
}

async function copyToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // fall through
    }
  }
  try {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.top = "-9999px";
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// 终端主体
// ---------------------------------------------------------------------------

function ConsoleTerminal() {
  const { message } = AntApp.useApp();
  const [targets, setTargets] = useState<SandboxConsoleTarget[]>([]);
  const [targetsLoading, setTargetsLoading] = useState(false);
  const [targetsError, setTargetsError] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);

  const [selected, setSelected] = useState<SandboxConsoleTarget | null>(null);
  const [cwd, setCwd] = useState("/workspace");
  const [running, setRunning] = useState(false);
  const [timeoutSeconds, setTimeoutSeconds] = useState(15);
  const [fullscreen, setFullscreen] = useState(false);

  const hostRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const rawLogRef = useRef("");
  const cwdRef = useRef("/workspace");
  const timeoutRef = useRef(15);
  const runningRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  const sendRef = useRef<((cmd: string) => void) | null>(null);

  const selectedLeaseId = selected?.lease_id ?? "";

  useEffect(() => {
    timeoutRef.current = timeoutSeconds;
  }, [timeoutSeconds]);

  // 目标列表：挂载/手动刷新；未连接时每 15 秒静默刷新。
  useEffect(() => {
    let cancelled = false;
    const load = (silent: boolean) => {
      if (!silent) setTargetsLoading(true);
      sandboxApi
        .consoleTargets()
        .then((res) => {
          if (cancelled) return;
          setTargets(res.items ?? []);
          setTargetsError(null);
        })
        .catch((err: unknown) => {
          if (!cancelled) setTargetsError(errText(err, "加载可连接沙箱失败"));
        })
        .finally(() => {
          if (!cancelled && !silent) setTargetsLoading(false);
        });
    };
    load(false);
    if (selectedLeaseId) {
      return () => {
        cancelled = true;
      };
    }
    const timer = window.setInterval(() => load(true), 15000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [reloadToken, selectedLeaseId]);

  // 全屏/布局尺寸变化后重新 fit（ResizeObserver 之外的双保险）。
  useEffect(() => {
    if (!selected) return;
    const timer = window.setTimeout(() => {
      try {
        fitRef.current?.fit();
      } catch {
        // 容器尚未布局完成时忽略
      }
    }, 60);
    return () => window.clearTimeout(timer);
  }, [fullscreen, selected]);

  // 终端生命周期：选中目标后创建 xterm；切换/断开时销毁。
  useEffect(() => {
    const host = hostRef.current;
    if (!selected || !host) return;
    const term = new Terminal({
      cursorBlink: true,
      cursorStyle: "block",
      fontSize: 13,
      fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, 'Liberation Mono', monospace",
      scrollback: 5000,
      convertEol: false,
      theme: {
        background: "#0f1115",
        foreground: "#e5e7eb",
        cursor: "#7dd3fc",
        selectionBackground: "#1e3a5f",
      },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host);
    try {
      fit.fit();
    } catch {
      // 容器尚未有尺寸时忽略，ResizeObserver 会再 fit。
    }
    termRef.current = term;
    fitRef.current = fit;
    cwdRef.current = "/workspace";
    setCwd("/workspace");
    rawLogRef.current = "";
    runningRef.current = false;
    setRunning(false);

    const history = loadHistory();
    let historyIndex = -1;
    let line = { buf: "", cursor: 0 };
    let disposed = false;

    const writePrompt = (withNewline: boolean) => {
      if (withNewline) term.write(CRLF);
      term.write(PROMPT_COLOR + promptText(cwdRef.current) + RESET);
    };
    const redrawLine = () => {
      term.write(CR + ESC + "[2K" + PROMPT_COLOR + promptText(cwdRef.current) + RESET + line.buf);
      const back = line.buf.length - line.cursor;
      if (back > 0) term.write(ESC + "[" + back + "D");
    };
    const resetLine = () => {
      line = { buf: "", cursor: 0 };
      historyIndex = -1;
    };

    const appendRaw = (text: string) => {
      rawLogRef.current += text;
    };

    const send = async (raw: string) => {
      const cmd = raw.trim();
      if (!cmd || runningRef.current || disposed) return;
      if (cmd === "clear") {
        term.clear();
        term.write(PROMPT_COLOR + promptText(cwdRef.current) + RESET);
        term.scrollToBottom();
        return;
      }
      resetLine();
      runningRef.current = true;
      setRunning(true);
      appendRaw(promptText(cwdRef.current) + cmd + CRLF);
      if (history[history.length - 1] !== cmd) {
        history.push(cmd);
        if (history.length > HISTORY_LIMIT) history.splice(0, history.length - HISTORY_LIMIT);
        saveHistory(history);
      }
      historyIndex = -1;
      const controller = new AbortController();
      abortRef.current = controller;
      try {
        const result: SandboxConsoleExecResult = await sandboxApi.consoleExec(
          {
            leaseId: selected.lease_id,
            command: cmd,
            cwd: cwdRef.current,
            timeoutSeconds: timeoutRef.current,
          },
          controller.signal,
        );
        if (disposed) return;
        if (result.cwd) {
          cwdRef.current = result.cwd;
          setCwd(result.cwd);
        }
        const stdout = toTerminalText(result.stdout || "");
        const stderr = toTerminalText(result.stderr || "");
        if (stdout) {
          term.write(stdout);
          appendRaw(result.stdout || "");
        }
        if (stderr) {
          term.write(RED + stderr + RESET);
          appendRaw(result.stderr || "");
        }
        if (!stdout && !stderr) {
          term.write(DIM + "（无输出）" + RESET);
        }
        term.write(CRLF);
        const exitColor =
          result.incomplete || result.timed_out
            ? YELLOW
            : result.exit_code === 0
              ? GREEN
              : YELLOW;
        const exitLabel = result.incomplete
          ? "exit " + (result.exit_code >= 0 ? result.exit_code : "?") + "（execd 未确认）"
          : "exit " + result.exit_code;
        const exitText =
          exitLabel +
          (result.timed_out ? " · 超时" : "") +
          " · " +
          result.duration_ms +
          " ms" +
          (result.truncated ? " · 输出已截断（64 KiB）" : "");
        term.write(exitColor + exitText + RESET);
        appendRaw(exitText + CRLF);
        writePrompt(true);
      } catch (err) {
        if (disposed) return;
        const aborted = err instanceof DOMException && err.name === "AbortError";
        if (aborted) {
          term.write(YELLOW + "^C 已中断" + RESET);
          appendRaw("^C 已中断" + CRLF);
        } else {
          const detail = errText(err, "命令执行失败");
          term.write(RED + detail + RESET);
          appendRaw(detail + CRLF);
        }
        writePrompt(true);
      } finally {
        if (!disposed) {
          runningRef.current = false;
          setRunning(false);
          abortRef.current = null;
          term.focus();
          term.scrollToBottom();
        }
      }
    };
    sendRef.current = (cmd: string) => void send(cmd);

    const onDataDisposable = term.onData((data: string) => {
      if (runningRef.current) {
        if (data === CTRL_C && abortRef.current) {
          abortRef.current.abort();
        }
        return;
      }
      if (data === CR) {
        if (!line.buf.trim()) {
          term.write(CRLF);
          writePrompt(false);
          resetLine();
          return;
        }
        const cmd = line.buf;
        term.write(CRLF);
        void send(cmd);
        return;
      }
      if (data === BACKSPACE) {
        if (line.cursor <= 0) return;
        line.buf = line.buf.slice(0, line.cursor - 1) + line.buf.slice(line.cursor);
        line.cursor -= 1;
        redrawLine();
        return;
      }
      if (data === CTRL_C) {
        term.write(CRLF + YELLOW + "^C" + RESET);
        writePrompt(false);
        resetLine();
        return;
      }
      if (data === CTRL_L) {
        term.clear();
        term.write(PROMPT_COLOR + promptText(cwdRef.current) + RESET + line.buf);
        if (line.buf.length - line.cursor > 0) {
          term.write(ESC + "[" + (line.buf.length - line.cursor) + "D");
        }
        return;
      }
      if (data === CTRL_U) {
        line = { buf: "", cursor: 0 };
        redrawLine();
        return;
      }
      if (data === ESC + "[A" || data === ESC + "[B") {
        if (!history.length) return;
        if (data === ESC + "[A") {
          historyIndex = historyIndex < 0 ? history.length - 1 : Math.max(0, historyIndex - 1);
        } else {
          if (historyIndex < 0) return;
          historyIndex += 1;
          if (historyIndex >= history.length) {
            historyIndex = -1;
            line = { buf: "", cursor: 0 };
            redrawLine();
            return;
          }
        }
        const value = historyIndex >= 0 ? history[historyIndex] ?? "" : "";
        line = { buf: value, cursor: value.length };
        redrawLine();
        return;
      }
      if (data === ESC + "[C") {
        if (line.cursor < line.buf.length) {
          line.cursor += 1;
          term.write(ESC + "[C");
        }
        return;
      }
      if (data === ESC + "[D") {
        if (line.cursor > 0) {
          line.cursor -= 1;
          term.write(ESC + "[D");
        }
        return;
      }
      if (data === ESC + "[H" || data === ESC + "[1~") {
        if (line.cursor > 0) term.write(ESC + "[" + line.cursor + "D");
        line.cursor = 0;
        return;
      }
      if (data === ESC + "[F" || data === ESC + "[4~") {
        const forward = line.buf.length - line.cursor;
        if (forward > 0) term.write(ESC + "[" + forward + "C");
        line.cursor = line.buf.length;
        return;
      }
      if (data === ESC + "[3~") {
        if (line.cursor < line.buf.length) {
          line.buf = line.buf.slice(0, line.cursor) + line.buf.slice(line.cursor + 1);
          redrawLine();
        }
        return;
      }
      // 过滤控制字符；正常输入/粘贴直接插入光标位置（多字符粘贴也支持）。
      const printable = Array.from(data)
        .filter((ch) => ch >= " " && ch !== BACKSPACE)
        .join("");
      if (!printable) return;
      if (line.cursor === line.buf.length) {
        line.buf += printable;
        line.cursor = line.buf.length;
        term.write(printable);
      } else {
        line.buf = line.buf.slice(0, line.cursor) + printable + line.buf.slice(line.cursor);
        line.cursor += printable.length;
        redrawLine();
      }
    });

    const resizeObserver = new ResizeObserver(() => {
      try {
        fit.fit();
      } catch {
        // ignore
      }
    });
    resizeObserver.observe(host);
    const onWindowResize = () => {
      try {
        fit.fit();
      } catch {
        // ignore
      }
    };
    window.addEventListener("resize", onWindowResize);

    // 欢迎信息 + 初始 prompt（同一终端视图内，无独立输入框）。
    term.write(PROMPT_COLOR + "已连接租约 " + selected.lease_id + RESET + CRLF);
    term.write(
      DIM +
        "运行时 " +
        selected.runtime_id +
        " · 状态 " +
        selected.state +
        " · 到期 " +
        formatTime(selected.expires_at) +
        RESET +
        CRLF,
    );
    term.write(
      DIM +
        "Xshell 风格：Enter 执行 / ↑↓ 历史 / Ctrl+L 清屏 / Ctrl+C 中断 / ll·la·l 可用 / prompt 保留 cd 后的目录" +
        RESET +
        CRLF,
    );
    writePrompt(false);
    term.focus();

    return () => {
      disposed = true;
      abortRef.current?.abort();
      window.removeEventListener("resize", onWindowResize);
      resizeObserver.disconnect();
      onDataDisposable.dispose();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
      sendRef.current = null;
    };
    // selected identity is the only reason to rebuild the terminal.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected]);

  const disconnect = useCallback(() => {
    abortRef.current?.abort();
    setSelected(null);
    termRef.current?.dispose();
    termRef.current = null;
  }, []);

  const clearTerminal = useCallback(() => {
    const term = termRef.current;
    if (!term) return;
    term.clear();
    term.write(PROMPT_COLOR + promptText(cwdRef.current) + RESET);
    term.focus();
  }, []);

  const copyFromTerminal = useCallback(async () => {
    const term = termRef.current;
    const selection = term?.getSelection() ?? "";
    const text = selection || rawLogRef.current;
    if (!text) return;
    const ok = await copyToClipboard(text);
    if (ok) message.success(selection ? "已复制选中内容" : "已复制终端记录");
    else message.error("复制失败，请手动选择文本复制");
  }, [message]);

  const downloadLog = useCallback(() => {
    if (!rawLogRef.current) return;
    try {
      const blob = new Blob([rawLogRef.current], { type: "text/plain;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      const base = (selected?.lease_id || "sandbox-console").replace(/[^A-Za-z0-9._-]+/g, "-");
      anchor.href = url;
      anchor.download = "console-" + base + ".log";
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch {
      message.error("下载终端记录失败");
    }
  }, [message, selected]);

  const runQuick = useCallback((cmd: string) => {
    sendRef.current?.(cmd);
    termRef.current?.focus();
  }, []);

  return (
    <div style={{ display: "flex", gap: 16, alignItems: "stretch", flexWrap: "wrap" }}>
      <Card
        size="small"
        title={
          <Space size={6}>
            <span>可连接沙箱</span>
            <Tag style={{ marginInlineEnd: 0 }}>{targets.length}</Tag>
          </Space>
        }
        extra={
          <Button
            type="text"
            size="small"
            icon={<ReloadOutlined />}
            loading={targetsLoading}
            onClick={() => setReloadToken((token) => token + 1)}
          />
        }
        style={{ width: 300, flex: "0 0 300px", borderRadius: 12 }}
        styles={{ body: { padding: 8, maxHeight: 588, overflow: "auto" } }}
      >
        {targetsError ? (
          <Alert
            type="error"
            showIcon
            style={{ marginBottom: 8 }}
            message={targetsError}
            action={
              <Button size="small" onClick={() => setReloadToken((token) => token + 1)}>
                重试
              </Button>
            }
          />
        ) : null}
        {targets.length === 0 ? (
          <Empty
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            description="暂无可连接沙箱"
            style={{ padding: "28px 0" }}
          />
        ) : (
          <List
            size="small"
            dataSource={targets}
            renderItem={(row) => {
              const active = selected?.lease_id === row.lease_id;
              const meta = LEASE_STATE[row.state];
              return (
                <List.Item
                  onClick={() => {
                    if (!running) setSelected(row);
                  }}
                  style={{
                    cursor: running ? "not-allowed" : "pointer",
                    padding: "8px 10px",
                    marginBottom: 6,
                    borderRadius: 8,
                    border: "1px solid " + (active ? "#7dd3fc" : "#eceff3"),
                    background: active ? "#f0f9ff" : "#fff",
                  }}
                  actions={[
                    <Button
                      key="connect"
                      size="small"
                      type={active ? "default" : "primary"}
                      ghost={!active}
                      disabled={running || active}
                      onClick={(event) => {
                        event.stopPropagation();
                        if (!running) setSelected(row);
                      }}
                    >
                      {active ? "已连接" : "连接"}
                    </Button>,
                  ]}
                >
                  <List.Item.Meta
                    title={
                      <Space size={6}>
                        <span style={{ fontFamily: "monospace", fontSize: 12 }}>
                          {shortId(row.lease_id)}
                        </span>
                        <Tag color={meta?.color ?? "default"} style={{ marginInlineEnd: 0 }}>
                          {meta?.label ?? row.state}
                        </Tag>
                      </Space>
                    }
                    description={
                      <span style={{ fontSize: 11, color: "#8a8f98" }}>
                        uid {uidText(row.uid)} · {row.purpose || "-"} · 到期 {formatTime(row.expires_at)}
                      </span>
                    }
                  />
                </List.Item>
              );
            }}
          />
        )}
      </Card>

      <div
        style={{
          flex: "1 1 560px",
          minWidth: 420,
          position: fullscreen ? "fixed" : "relative",
          inset: fullscreen ? 16 : undefined,
          zIndex: fullscreen ? 1200 : undefined,
          borderRadius: 12,
          overflow: "hidden",
          border: "1px solid #1f2937",
          background: "#0b0e14",
          boxShadow: "0 12px 32px rgba(15, 23, 42, 0.18)",
          display: "flex",
          flexDirection: "column",
          height: fullscreen ? "calc(100vh - 32px)" : 560,
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            flexWrap: "wrap",
            gap: 8,
            padding: "9px 12px",
            background: "#12161d",
            borderBottom: "1px solid #1f2937",
          }}
        >
          <Space size={8} wrap style={{ flex: 1, minWidth: 240 }}>
            <span
              style={{
                width: 8,
                height: 8,
                borderRadius: 4,
                background: selected ? "#34d399" : "#6b7280",
                boxShadow: selected ? "0 0 0 3px rgba(52, 211, 153, 0.14)" : undefined,
              }}
            />
            <Typography.Text style={{ color: "#f3f4f6", fontSize: 12, fontWeight: 600 }}>
              运维终端
            </Typography.Text>
            {selected ? (
              <>
                <span style={{ color: "#cbd5e1", fontFamily: "monospace", fontSize: 12 }}>
                  {promptText(cwd)}
                </span>
                <span style={{ color: "#6b7280", fontSize: 11 }}>
                  uid {uidText(selected.uid)} · 到期 {formatTime(selected.expires_at)}
                </span>
                {running ? <Tag color="processing" style={{ marginInlineEnd: 0 }}>执行中</Tag> : null}
              </>
            ) : (
              <span style={{ color: "#6b7280", fontSize: 12 }}>未连接 · 在左侧选择租约</span>
            )}
          </Space>
          <Space size={2} wrap>
            <Select
              size="small"
              value={timeoutSeconds}
              options={TIMEOUT_OPTIONS}
              disabled={running}
              onChange={(value) => setTimeoutSeconds(value)}
              style={{ width: 88 }}
              variant="borderless"
            />
            <Tooltip title="复制选中内容（无选中则复制整个记录）">
              <Button
                type="text"
                size="small"
                icon={<CopyOutlined />}
                disabled={!selected}
                style={{ color: "#9ca3af" }}
                onClick={() => void copyFromTerminal()}
              />
            </Tooltip>
            <Tooltip title="下载终端记录">
              <Button
                type="text"
                size="small"
                icon={<DownloadOutlined />}
                disabled={!selected}
                style={{ color: "#9ca3af" }}
                onClick={downloadLog}
              />
            </Tooltip>
            <Tooltip title="清屏">
              <Button
                type="text"
                size="small"
                icon={<ClearOutlined />}
                disabled={!selected}
                style={{ color: "#9ca3af" }}
                onClick={clearTerminal}
              />
            </Tooltip>
            <Tooltip title={fullscreen ? "退出全屏" : "全屏"}>
              <Button
                type="text"
                size="small"
                icon={fullscreen ? <CompressOutlined /> : <ExpandOutlined />}
                disabled={!selected}
                style={{ color: "#9ca3af" }}
                onClick={() => setFullscreen((value) => !value)}
              />
            </Tooltip>
            <Tooltip title="断开连接">
              <Button
                type="text"
                size="small"
                danger
                icon={<DisconnectOutlined />}
                disabled={!selected}
                onClick={disconnect}
              />
            </Tooltip>
          </Space>
        </div>

        <div
          ref={hostRef}
          onClick={() => termRef.current?.focus()}
          style={{
            flex: 1,
            minHeight: 0,
            padding: "10px 12px",
            background: "#0b0e14",
            display: selected ? "block" : "none",
          }}
        />
        {!selected ? (
          <div
            style={{
              flex: 1,
              display: "grid",
              placeItems: "center",
              color: "#4b5563",
              fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
              fontSize: 12,
            }}
          >
            <div style={{ textAlign: "center", lineHeight: 1.9 }}>
              <div style={{ color: "#9ca3af", fontSize: 13, marginBottom: 4 }}>未连接沙箱</div>
              在左侧选择一个活跃租约，即可在终端内直接输入命令
            </div>
          </div>
        ) : null}

        <div
          style={{
            display: "flex",
            alignItems: "center",
            flexWrap: "wrap",
            gap: 6,
            padding: "6px 10px",
            background: "#12161d",
            borderTop: "1px solid #1f2937",
          }}
        >
          <span style={{ color: "#6b7280", fontSize: 11 }}>快捷</span>
          {QUICK_COMMANDS.map((cmd) => (
            <Button
              key={cmd}
              size="small"
              type="text"
              disabled={!selected || running}
              onClick={() => runQuick(cmd)}
              style={{
                height: 24,
                padding: "0 8px",
                borderRadius: 6,
                background: "#1a1f28",
                color: "#9ca3af",
                fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
                fontSize: 11,
              }}
            >
              {cmd}
            </Button>
          ))}
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Tab 入口：viewer 只看到 403 风格提示，不发任何请求
// ---------------------------------------------------------------------------

export default function ConsoleTab({ isAdmin }: { isAdmin: boolean }) {
  if (!isAdmin) {
    return (
      <Alert
        type="error"
        showIcon
        message="403 · 仅 admin 可用"
        description="运维终端会以管理员身份在用户沙箱内执行 shell 命令，仅 admin 角色可用；viewer 无法查看目标列表或执行命令。"
      />
    );
  }
  return <ConsoleTerminal />;
}
