// 依赖选择器（PackagePicker）：包名校验搜索 + 版本选择，供解析/安装两个弹窗共用。
//
// 交互分层：
//   1. 主路径：输入至少 2 个字符，300ms 防抖调用 /api/sandbox/packages/search，
//      从结果里点选包名加入「已选依赖」卡片；每张卡片按需拉取 versions 接口，
//      默认「最新（自动）」= 不锁定版本，也可选具体版本或手动填写版本号。
//   2. 兜底：搜索索引 503/502/404 / 索引未就绪 / 上游失败时提示「索引加载失败/不可用」，
//      并可直接展开「手动输入 spec」文本域（与已选依赖合并提交）。
//   3. 上限：最多 20 个包，按名称去重；冲突/超限用 message 提示而不是静默丢弃。
// 组件是纯受控的：value/onChange 暴露 PackageSelection[]（{name, version?}），
// manualSpecs/onManualSpecsChange 暴露高级用户的原始 spec 文本。

import { useCallback, useEffect, useRef, useState } from "react";
import {
  Alert,
  App as AntApp,
  Button,
  Card,
  Empty,
  Input,
  List,
  Select,
  Space,
  Spin,
  Tooltip,
  Typography,
} from "antd";
import type { TextAreaRef } from "antd/es/input/TextArea";
import { DeleteOutlined, ReloadOutlined, SearchOutlined } from "@ant-design/icons";
import {
  sandboxApi,
  type SandboxPackageSearchResult,
  type SandboxPackageVersions,
} from "../../api/sandbox";
import { errStatus, errText } from "./common";

/** 已选依赖：version 为空表示「最新（自动）」，提交时为纯包名。 */
export interface PackageSelection {
  name: string;
  version?: string;
}

/** 解析/安装共用的选择上限（后端 spec 上限 30，选择器保持 20 便于人工确认）。 */
export const MAX_PACKAGE_SELECTIONS = 20;

/** 换行/逗号分隔的 spec 文本 → 去空去重的 spec 列表（不做任何 shell 解释）。 */
export function parseSpecs(text: string): string[] {
  const seen = new Set<string>();
  const specs: string[] = [];
  for (const part of text.split(/[\n,，;；]+/)) {
    const spec = part.trim();
    if (!spec || seen.has(spec)) continue;
    seen.add(spec);
    specs.push(spec);
  }
  return specs;
}

/** 选择 → install/resolve 的 spec 列表：有版本锁 name==version，否则纯包名。 */
export function selectionsToSpecs(list: PackageSelection[]): string[] {
  const seen = new Set<string>();
  const specs: string[] = [];
  for (const item of list) {
    const spec = item.version ? item.name + "==" + item.version : item.name;
    if (seen.has(spec)) continue;
    seen.add(spec);
    specs.push(spec);
  }
  return specs;
}

/** 已选依赖 + 手动 spec 文本 → 去重后的最终 spec 列表（已选依赖优先）。 */
export function mergePackageSpecs(list: PackageSelection[], manualText: string): string[] {
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const spec of [...selectionsToSpecs(list), ...parseSpecs(manualText)]) {
    if (seen.has(spec)) continue;
    seen.add(spec);
    merged.push(spec);
  }
  return merged;
}

function isSameName(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/** 单张已选卡片：按需拉版本列表，失败可重试或手动填版本。 */
function SelectedPackageCard({
  item,
  disabled,
  onChange,
  onRemove,
}: {
  item: PackageSelection;
  disabled?: boolean;
  onChange: (next: PackageSelection) => void;
  onRemove: () => void;
}) {
  const [meta, setMeta] = useState<SandboxPackageVersions | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<{ message: string; status: number } | null>(null);
  const [manual, setManual] = useState(false);
  const [retryToken, setRetryToken] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    sandboxApi
      .packageVersions(item.name)
      .then((data) => {
        if (!cancelled) setMeta(data);
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setError({ message: errText(err, "版本列表加载失败"), status: errStatus(err) });
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [item.name, retryToken]);

  const versions = meta?.versions ?? [];
  const latest = meta?.latest_version || "";
  // 默认「最新（自动）」不锁版本；已知 latest_version 时把当前最新版本展示在标签里。
  const options: { value: string; label: string }[] = [
    { value: "", label: latest ? "最新（自动，当前 " + latest + "）" : "最新（自动）" },
  ];
  if (latest && !versions.includes(latest)) {
    options.push({ value: latest, label: latest + "（最新）" });
  }
  for (const version of versions) {
    options.push({ value: version, label: version === latest ? version + "（最新）" : version });
  }
  if (item.version && !options.some((option) => option.value === item.version)) {
    options.push({ value: item.version, label: item.version + "（自定义）" });
  }

  const versionControl = loading ? (
    <Select
      loading
      disabled
      placeholder="加载版本…"
      style={{ width: 200 }}
      options={[{ value: "", label: "加载版本…" }]}
    />
  ) : error && !manual ? (
    <Space size={2} wrap>
      <Typography.Text type="danger" style={{ fontSize: 12 }}>
        版本加载失败
      </Typography.Text>
      <Button size="small" type="link" icon={<ReloadOutlined />} disabled={disabled} onClick={() => setRetryToken((t) => t + 1)}>
        重试
      </Button>
      <Button size="small" type="link" disabled={disabled} onClick={() => setManual(true)}>
        手动输入
      </Button>
    </Space>
  ) : manual ? (
    <Space.Compact>
      <Input
        allowClear
        size="small"
        style={{ width: 180 }}
        value={item.version ?? ""}
        disabled={disabled}
        placeholder="手动输入版本，例如 1.2.0"
        onChange={(e) => onChange({ ...item, version: e.target.value.trim() || undefined })}
        onPressEnter={() => setManual(false)}
      />
      <Button size="small" disabled={disabled} onClick={() => setManual(false)}>
        列表
      </Button>
    </Space.Compact>
  ) : (
    <Space size={2}>
      <Select
        size="small"
        style={{ width: 200 }}
        value={item.version ?? ""}
        disabled={disabled}
        options={options}
        onChange={(value: string) => onChange({ ...item, version: value || undefined })}
        popupMatchSelectWidth={false}
      />
      <Button size="small" type="link" disabled={disabled} onClick={() => setManual(true)}>
        手动
      </Button>
    </Space>
  );

  return (
    <Card size="small" styles={{ body: { padding: "8px 10px" } }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <Typography.Text strong style={{ flex: "1 1 140px", minWidth: 0, wordBreak: "break-all" }}>
          {item.name}
        </Typography.Text>
        {versionControl}
        <Tooltip title="移除该依赖">
          <Button
            size="small"
            type="text"
            danger
            icon={<DeleteOutlined />}
            disabled={disabled}
            aria-label={"移除 " + item.name}
            onClick={onRemove}
          />
        </Tooltip>
      </div>
      <div style={{ marginTop: 4, fontSize: 12, color: "#86868b", lineHeight: 1.5, wordBreak: "break-word" }}>
        {loading
          ? "正在获取版本列表…"
          : error
            ? error.message
            : latest
              ? "最新版本 " + latest + (meta?.summary ? " · " + meta.summary : "")
              : "未获取到版本信息，可点「手动」直接填写版本号"}
      </div>
    </Card>
  );
}

export interface PackagePickerProps {
  /** 已选依赖（受控，最多 max 个，按包名去重）。 */
  value: PackageSelection[];
  onChange: (next: PackageSelection[]) => void;
  /** 高级用户手动 spec 兜底文本（受控，与已选依赖合并提交）。 */
  manualSpecs: string;
  onManualSpecsChange: (next: string) => void;
  /** 构建/解析进行中时禁用所有交互。 */
  disabled?: boolean;
  /** 选择上限，默认 MAX_PACKAGE_SELECTIONS。 */
  max?: number;
}

/**
 * 依赖选择器：包名搜索 + 版本选择 + 手动 spec 兜底。
 * 选择结果通过 value/onChange 暴露为 {name, version?}[]；手动 spec 独立受控，
 * 由调用方决定最终 spec 合并方式（见 mergePackageSpecs）。
 */
export default function PackagePicker({
  value,
  onChange,
  manualSpecs,
  onManualSpecsChange,
  disabled = false,
  max = MAX_PACKAGE_SELECTIONS,
}: PackagePickerProps) {
  const { message } = AntApp.useApp();
  const [keyword, setKeyword] = useState("");
  const [result, setResult] = useState<SandboxPackageSearchResult | null>(null);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<{ message: string; status: number } | null>(null);
  const [searchToken, setSearchToken] = useState(0);
  const [manualOpen, setManualOpen] = useState(manualSpecs.trim().length > 0);
  const manualRef = useRef<TextAreaRef | null>(null);

  // 外部预填手动 spec（例如解析结果超过选择上限）时自动展开兜底区。
  useEffect(() => {
    if (manualSpecs.trim().length > 0) setManualOpen(true);
  }, [manualSpecs]);

  const query = keyword.trim();
  const showQuery = query.length >= 2;

  // 300ms 防抖 + 最短 2 字符；卸载/换词时取消未完成的渲染。
  useEffect(() => {
    if (query.length < 2) {
      setResult(null);
      setSearchError(null);
      setSearching(false);
      return;
    }
    let cancelled = false;
    setSearching(true);
    setSearchError(null);
    const timer = window.setTimeout(() => {
      sandboxApi
        .packageSearch({ q: query, limit: 20 })
        .then((data) => {
          if (cancelled) return;
          setResult(data);
          setSearchError(null);
        })
        .catch((err: unknown) => {
          if (cancelled) return;
          setResult(null);
          setSearchError({ message: errText(err, "包搜索失败"), status: errStatus(err) });
        })
        .finally(() => {
          if (!cancelled) setSearching(false);
        });
    }, 300);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [query, searchToken]);

  const openManual = useCallback(() => {
    setManualOpen(true);
    window.setTimeout(() => manualRef.current?.focus(), 60);
  }, []);

  const addPackage = useCallback(
    (name: string) => {
      if (disabled) return;
      if (value.some((item) => isSameName(item.name, name))) {
        message.info(name + " 已在依赖列表中");
        return;
      }
      if (value.length >= max) {
        message.warning("最多选择 " + max + " 个依赖");
        return;
      }
      onChange([...value, { name }]);
    },
    [disabled, max, message, onChange, value],
  );

  const updateSelection = useCallback(
    (name: string, next: PackageSelection) => {
      onChange(value.map((item) => (item.name === name ? next : item)));
    },
    [onChange, value],
  );

  const removeSelection = useCallback(
    (name: string) => {
      onChange(value.filter((item) => item.name !== name));
    },
    [onChange, value],
  );

  // 503 = 索引加载失败/不可用；404/502 = 依赖管理路由或上游未启用，同样降级手填。
  const indexUnavailable =
    searchError !== null &&
    (searchError.status === 503 || searchError.status === 404 || searchError.status === 502);
  const readyHint = result !== null && result.index_ready === false;
  const unavailableHint = indexUnavailable || readyHint;
  const selectedCount = value.length;

  return (
    <div>
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <Input
          allowClear
          prefix={<SearchOutlined style={{ color: "#86868b" }} />}
          placeholder="搜索 PyPI 包名（至少 2 个字符），例如 python-docx"
          aria-label="搜索 PyPI 包名"
          value={keyword}
          disabled={disabled}
          maxLength={64}
          onChange={(e) => setKeyword(e.target.value)}
          style={{ flex: 1, minWidth: 260 }}
        />
        {selectedCount > 0 ? (
          <Typography.Text type="secondary" style={{ whiteSpace: "nowrap" }}>
            已选 {selectedCount}/{max}
          </Typography.Text>
        ) : null}
      </div>
      <div style={{ marginTop: 6, fontSize: 12, color: "#86868b" }}>
        输入至少 2 个字符自动搜索（300ms 防抖）；选中后可指定版本，默认安装最新版本。
      </div>

      {unavailableHint ? (
        <Alert
          type="warning"
          showIcon
          style={{ marginTop: 10 }}
          message="包搜索索引加载失败/不可用"
          description={
            <span>
              {searchError?.message || "后端索引尚未就绪，搜索暂不可用"}
              。可稍后重试，或使用
              <Button type="link" size="small" style={{ padding: "0 2px" }} onClick={openManual}>
                手动输入 spec
              </Button>
              直接填写包名（例如 requests==2.32.3）。
            </span>
          }
          action={
            <Space size={4}>
              <Button size="small" onClick={() => setSearchToken((t) => t + 1)}>
                重试
              </Button>
              <Button size="small" type="link" onClick={openManual}>
                手动输入
              </Button>
            </Space>
          }
        />
      ) : searchError ? (
        <Alert
          type="error"
          showIcon
          style={{ marginTop: 10 }}
          message="包搜索失败"
          description={searchError.message}
          action={
            <Space size={4}>
              <Button size="small" onClick={() => setSearchToken((t) => t + 1)}>
                重试
              </Button>
              <Button size="small" type="link" onClick={openManual}>
                手动输入
              </Button>
            </Space>
          }
        />
      ) : null}

      {showQuery && !searchError ? (
        <div
          style={{
            marginTop: 10,
            maxHeight: 240,
            overflow: "auto",
            border: "1px solid #e5e5ea",
            borderRadius: 8,
            background: "#ffffff",
          }}
        >
          {searching && (!result || (result.items ?? []).length === 0) ? (
            <div style={{ display: "grid", placeItems: "center", padding: "20px 12px", gap: 6 }}>
              <Spin size="small" />
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                搜索中…
              </Typography.Text>
            </div>
          ) : result && (result.items ?? []).length > 0 ? (
            <List
              size="small"
              dataSource={result.items}
              renderItem={(hit) => {
                const added = value.some((item) => isSameName(item.name, hit.name));
                return (
                  <List.Item
                    style={{ padding: "6px 12px" }}
                    actions={[
                      <Button
                        key="add"
                        size="small"
                        type="link"
                        disabled={disabled || added}
                        onClick={() => addPackage(hit.name)}
                      >
                        {added ? "已添加" : "添加"}
                      </Button>,
                    ]}
                  >
                    <Typography.Text
                      strong={!added}
                      type={added ? "secondary" : undefined}
                      style={{ wordBreak: "break-all" }}
                    >
                      {hit.name}
                    </Typography.Text>
                  </List.Item>
                );
              }}
            />
          ) : !searching ? (
            <Empty
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              description={result ? "未找到匹配的包，可更换关键词或手动输入 spec" : "暂无搜索结果"}
              style={{ margin: "16px 0" }}
            />
          ) : null}
        </div>
      ) : null}

      <div style={{ marginTop: 14 }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 6 }}>
          <Typography.Text strong>
            已选依赖（{selectedCount}/{max}）
          </Typography.Text>
          {selectedCount > 0 ? (
            <Button size="small" type="link" danger disabled={disabled} onClick={() => onChange([])}>
              清空
            </Button>
          ) : null}
        </div>
        {selectedCount === 0 ? (
          <Empty
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            description="尚未选择依赖，可搜索添加，或展开下方「手动输入 spec」"
            style={{ margin: "8px 0" }}
          />
        ) : (
          <Space direction="vertical" size={8} style={{ width: "100%" }}>
            {value.map((item) => (
              <SelectedPackageCard
                key={item.name}
                item={item}
                disabled={disabled}
                onChange={(next) => updateSelection(item.name, next)}
                onRemove={() => removeSelection(item.name)}
              />
            ))}
          </Space>
        )}
      </div>

      <div style={{ marginTop: 12 }}>
        <Button
          type="link"
          size="small"
          style={{ padding: 0 }}
          disabled={disabled && !manualOpen}
          onClick={() => {
            if (manualOpen) setManualOpen(false);
            else openManual();
          }}
        >
          {manualOpen ? "收起手动输入 spec" : "手动输入 spec（高级兜底）"}
        </Button>
        {manualOpen ? (
          <div style={{ marginTop: 6 }}>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              手动 spec 会与上方已选依赖合并提交；每行一个或用逗号分隔，例如 requests==2.32.3。仅在搜索不可用或有复杂版本约束时使用。
            </Typography.Text>
            <Input.TextArea
              ref={manualRef}
              rows={3}
              value={manualSpecs}
              disabled={disabled}
              placeholder={"requests==2.32.3\nnumpy>=1.26"}
              onChange={(e) => onManualSpecsChange(e.target.value)}
              style={{
                marginTop: 6,
                fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
                fontSize: 12,
              }}
            />
          </div>
        ) : null}
      </div>
    </div>
  );
}
