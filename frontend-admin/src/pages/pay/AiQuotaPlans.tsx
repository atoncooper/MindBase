import { useCallback, useEffect, useState } from "react";
import {
  Alert,
  App as AntApp,
  Button,
  Card,
  Input,
  InputNumber,
  Space,
  Switch,
  Table,
  Tabs,
  Tag,
  Typography,
} from "antd";
import { ReloadOutlined, SaveOutlined, UndoOutlined } from "@ant-design/icons";
import type { ColumnsType } from "antd/es/table";
import {
  payApi,
  type AiQuotaTier,
  type PayAiQuotaCatalogWrite,
  type PayAiQuotaModelPrice,
  type PayAiQuotaModelWeight,
  type PayAiQuotaPlanItem,
  type PayAiQuotaPolicy,
  type PayTierResourceQuotaItem,
  type PayTierResourceQuotaWrite,
} from "../../api/pay";
import { useAuth } from "../../auth";
import InfoNotice from "../../components/InfoNotice";
import { canManagePay } from "../../roles";

const TIER_META: Record<AiQuotaTier, { label: string; color: string }> = {
  FREE: { label: "免费", color: "default" },
  VIP: { label: "VIP", color: "blue" },
  SVIP: { label: "SVIP", color: "purple" },
  PROMAX: { label: "ProMax", color: "gold" },
};

const POLICY_TIERS: Array<{ key: string; label: string }> = [
  { key: "free", label: "免费" },
  { key: "vip", label: "VIP" },
  { key: "svip", label: "SVIP" },
  { key: "promax", label: "ProMax" },
];

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;
const DAY_SECONDS = 86_400;
const MICRO_YUAN = 1_000_000;

const formatNumber = (value: number) => value.toLocaleString("zh-CN");
const pretty = (value: unknown) => JSON.stringify(value ?? {}, null, 2);
const parseJSON = <T,>(text: string, label: string): T => {
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`${label} 不是合法 JSON`);
  }
};

type SaveKind = "plans" | "policy" | "resources" | null;

/**
 * 会员额度总控台（app-pay V13/V14）。
 *
 * 三个标签页分别维护：AI 额度方案、AI 策略、云盘 + 沙箱分档额度。所有数值
 * 都写入 app_pay（admin 直连 + 审计），app-ts / app-cloud / app-sandbox 运行时
 * 从 app-pay catalog 加载，不再依赖各自 YAML 里的业务数值。
 */
export default function PayAiQuotaPlans() {
  const { me } = useAuth();
  const isAdmin = canManagePay(me?.role);
  const { message, modal } = AntApp.useApp();

  const [plans, setPlans] = useState<PayAiQuotaPlanItem[]>([]);
  const [reference, setReference] = useState(10);
  const [policy, setPolicy] = useState<PayAiQuotaPolicy | null>(null);
  const [pricesText, setPricesText] = useState("{}");
  const [weightsText, setWeightsText] = useState("{}");
  const [kindCostText, setKindCostText] = useState("{}");
  const [externalText, setExternalText] = useState("[]");
  const [resources, setResources] = useState<PayTierResourceQuotaItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState<SaveKind>(null);
  const [resetting, setResetting] = useState<SaveKind>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const applyPolicy = (next: PayAiQuotaPolicy) => {
    setPolicy(next);
    setPricesText(pretty(next.prices));
    setWeightsText(pretty(next.modelWeights));
    setKindCostText(pretty(next.kindTokenCost));
    setExternalText(JSON.stringify(next.externalModels ?? [], null, 2));
  };

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [catalog, policyResp, resourceResp] = await Promise.all([
        payApi.aiQuotaPlans(),
        payApi.aiQuotaPolicy(),
        payApi.tierResourceQuotas(),
      ]);
      setPlans(catalog.plans);
      setReference(catalog.referencePricePerMTok);
      applyPolicy(policyResp);
      setResources(resourceResp.items);
      setLoadError(null);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : "加载失败");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const patchPlan = (tier: AiQuotaTier, patch: Partial<PayAiQuotaPlanItem>) => {
    setPlans((prev) => prev.map((p) => (p.tier === tier ? { ...p, ...patch } : p)));
  };

  const savePlans = async () => {
    if (!Number.isFinite(reference) || reference <= 0) {
      message.warning("参考价必须大于 0");
      return;
    }
    for (const p of plans) {
      const label = TIER_META[p.tier]?.label ?? p.tier;
      if (
        p.fiveHourTokens < 0 ||
        p.dailyTokens < 0 ||
        p.monthlyTokens < 0 ||
        p.codingPlanDailyTurns < 0
      ) {
        message.warning(`${label} 的 Credits 与 Coding Plan 轮次必须为非负整数`);
        return;
      }
      if (p.fiveHourTokens > p.dailyTokens || p.dailyTokens > p.monthlyTokens) {
        message.warning(`${label} 需满足 5 小时 Credits ≤ 每日 Credits ≤ 每月 Credits`);
        return;
      }
    }
    setSaving("plans");
    try {
      const body: PayAiQuotaCatalogWrite = {
        referencePricePerMTok: reference,
        plans: plans.map((p) => ({
          tier: p.tier,
          fiveHourTokens: p.fiveHourTokens,
          dailyTokens: p.dailyTokens,
          monthlyTokens: p.monthlyTokens,
          codingPlanDailyTurns: p.codingPlanDailyTurns,
        })),
      };
      const saved = await payApi.updateAiQuotaPlans(body);
      setPlans(saved.plans);
      setReference(saved.referencePricePerMTok);
      message.success("AI 额度方案已保存；app-ts 约 60 秒内刷新");
    } catch (err) {
      message.error(err instanceof Error ? err.message : "保存失败");
    } finally {
      setSaving(null);
    }
  };

  const patchPolicyTier = (
    field: "degradeAtPercent" | "costSoftMicroYuan" | "costGuardMicroYuan",
    tier: string,
    value: number,
  ) => {
    setPolicy((prev) => {
      if (!prev) return prev;
      return { ...prev, [field]: { ...prev[field], [tier]: value } };
    });
  };

  const savePolicy = async () => {
    if (!policy) return;
    setSaving("policy");
    try {
      const next: PayAiQuotaPolicy = {
        ...policy,
        prices: parseJSON<Record<string, PayAiQuotaModelPrice>>(pricesText, "模型单价"),
        modelWeights: parseJSON<Record<string, PayAiQuotaModelWeight>>(weightsText, "模型权重"),
        kindTokenCost: parseJSON<Record<string, number>>(kindCostText, "按次扣费"),
        externalModels: parseJSON<string[]>(externalText, "Coding Plan 模型清单"),
      };
      const saved = await payApi.updateAiQuotaPolicy(next);
      applyPolicy(saved);
      message.success("AI 策略已保存；app-ts 约 60 秒内生效");
    } catch (err) {
      message.error(err instanceof Error ? err.message : "保存失败");
    } finally {
      setSaving(null);
    }
  };

  const patchResource = (tier: AiQuotaTier, patch: Partial<PayTierResourceQuotaItem>) => {
    setResources((prev) => prev.map((r) => (r.tier === tier ? { ...r, ...patch } : r)));
  };

  const saveResources = async () => {
    const zeroCloud = resources.find((r) => r.cloudStorageBytes <= 0);
    if (zeroCloud) {
      message.warning(`${TIER_META[zeroCloud.tier]?.label ?? zeroCloud.tier} 的云盘容量必须大于 0`);
      return;
    }
    setSaving("resources");
    try {
      const body = {
        items: resources.map((r): PayTierResourceQuotaWrite => ({
          tier: r.tier,
          cloudStorageBytes: r.cloudStorageBytes,
          sandboxAcademicRun: r.sandboxAcademicRun,
          sandboxConcurrent: r.sandboxConcurrent,
          sandboxCpuSeconds: r.sandboxCpuSeconds,
          sandboxArtifactBytes: r.sandboxArtifactBytes,
          sandboxWorkspaceBytes: r.sandboxWorkspaceBytes,
          sandboxArtifactQuotaBytes: r.sandboxArtifactQuotaBytes,
          sandboxArtifactTtlSeconds: r.sandboxArtifactTtlSeconds,
        })),
      };
      const saved = await payApi.updateTierResourceQuotas(body);
      setResources(saved.items);
      message.success("云盘 / 沙箱额度已保存；各服务约 60 秒内生效");
    } catch (err) {
      message.error(err instanceof Error ? err.message : "保存失败");
    } finally {
      setSaving(null);
    }
  };

  /** 恢复某一标签页的出厂默认值（写审计；页面未保存的修改会丢失）。 */
  const confirmReset = (kind: Exclude<SaveKind, null>) => {
    const meta: Record<Exclude<SaveKind, null>, { title: string; content: string; success: string }> = {
      plans: {
        title: "恢复默认 AI 额度方案？",
        content:
          "将用 V13 出厂基线覆盖四档 Credits（5 小时 / 每日 / 每月）、Coding Plan 每日轮次与参考价（¥10 / 百万 Credits）；当前页面未保存的修改会丢失，并写入审计日志。",
        success: "AI 额度方案已恢复默认；app-ts 约 60 秒内刷新",
      },
      policy: {
        title: "恢复默认 AI 策略？",
        content:
          "将用 V14 出厂基线覆盖额度门禁、窗口、降级 / 成本阈值、模型单价与权重、按次扣费与 Coding Plan 模型清单；当前页面未保存的修改会丢失，并写入审计日志。",
        success: "AI 策略已恢复默认；app-ts 约 60 秒内生效",
      },
      resources: {
        title: "恢复默认云盘 / 沙箱额度？",
        content:
          "将用 V14 出厂基线覆盖四档云盘容量、沙箱日用 / 并发 / CPU、产物与工作区配额及 TTL；当前页面未保存的修改会丢失，并写入审计日志。",
        success: "云盘 / 沙箱额度已恢复默认；各服务约 60 秒内生效",
      },
    };
    modal.confirm({
      title: meta[kind].title,
      content: meta[kind].content,
      okText: "恢复默认",
      okButtonProps: { danger: true },
      cancelText: "取消",
      onOk: async () => {
        setResetting(kind);
        try {
          if (kind === "plans") {
            const saved = await payApi.resetAiQuotaPlans();
            setPlans(saved.plans);
            setReference(saved.referencePricePerMTok);
          } else if (kind === "policy") {
            applyPolicy(await payApi.resetAiQuotaPolicy());
          } else {
            setResources((await payApi.resetTierResourceQuotas()).items);
          }
          message.success(meta[kind].success);
        } catch (err) {
          message.error(err instanceof Error ? err.message : "恢复默认失败");
          throw err;
        } finally {
          setResetting(null);
        }
      },
    });
  };

  const numberCell = (record: PayAiQuotaPlanItem, field: "fiveHourTokens" | "dailyTokens" | "monthlyTokens" | "codingPlanDailyTurns") => {
    if (!isAdmin) return formatNumber(record[field]);
    return (
      <InputNumber
        min={0}
        precision={0}
        value={record[field]}
        onChange={(value) => patchPlan(record.tier, { [field]: Number(value ?? 0) })}
        style={{ width: 150 }}
      />
    );
  };

  const planColumns: ColumnsType<PayAiQuotaPlanItem> = [
    {
      title: "档位",
      dataIndex: "tier",
      width: 110,
      render: (tier: AiQuotaTier) => (
        <Tag color={TIER_META[tier]?.color}>{TIER_META[tier]?.label ?? tier}</Tag>
      ),
    },
    { title: "5 小时 Credits", dataIndex: "fiveHourTokens", width: 180, render: (_: number, r) => numberCell(r, "fiveHourTokens") },
    { title: "每日 Credits", dataIndex: "dailyTokens", width: 180, render: (_: number, r) => numberCell(r, "dailyTokens") },
    { title: "每月 Credits", dataIndex: "monthlyTokens", width: 210, render: (_: number, r) => numberCell(r, "monthlyTokens") },
    {
      title: "月度等值",
      key: "monthlyValue",
      width: 130,
      align: "right",
      render: (_: unknown, r) => {
        const yuan = (r.monthlyTokens * reference) / 1_000_000;
        return (
          <span style={{ fontVariantNumeric: "tabular-nums" }}>
            ¥{yuan.toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
          </span>
        );
      },
    },
    { title: "Coding Plan 每日轮次", dataIndex: "codingPlanDailyTurns", width: 190, render: (_: number, r) => numberCell(r, "codingPlanDailyTurns") },
    { title: "最后更新", dataIndex: "updatedAt", render: (v: string) => (v ? new Date(v).toLocaleString("zh-CN") : "—") },
  ];

  const policyTierColumns: ColumnsType<{ key: string; label: string }> = [
    {
      title: "档位",
      dataIndex: "label",
      width: 110,
      render: (_: string, r) => {
        const meta = TIER_META[r.key.toUpperCase() as AiQuotaTier];
        return <Tag color={meta?.color}>{r.label}</Tag>;
      },
    },
    {
      title: "L1 降级阈值（日额度 %）",
      width: 210,
      render: (_: unknown, r) => {
        const value = policy?.degradeAtPercent?.[r.key] ?? 0;
        if (!isAdmin) return `${value}%`;
        return (
          <InputNumber
            min={0}
            max={100}
            precision={0}
            value={value}
            onChange={(v) => patchPolicyTier("degradeAtPercent", r.key, Number(v ?? 0))}
            style={{ width: 130 }}
          />
        );
      },
    },
    {
      title: "成本软阈值（元）",
      width: 190,
      render: (_: unknown, r) => {
        const micro = policy?.costSoftMicroYuan?.[r.key] ?? 0;
        if (!isAdmin) return `¥${(micro / MICRO_YUAN).toLocaleString("zh-CN", { maximumFractionDigits: 4 })}`;
        return (
          <InputNumber
            min={0}
            step={1}
            precision={4}
            value={micro / MICRO_YUAN}
            onChange={(v) => patchPolicyTier("costSoftMicroYuan", r.key, Math.round(Number(v ?? 0) * MICRO_YUAN))}
            style={{ width: 150 }}
          />
        );
      },
    },
    {
      title: "成本熔断阈值（元）",
      width: 200,
      render: (_: unknown, r) => {
        const micro = policy?.costGuardMicroYuan?.[r.key] ?? 0;
        if (!isAdmin) return `¥${(micro / MICRO_YUAN).toLocaleString("zh-CN", { maximumFractionDigits: 4 })}`;
        return (
          <InputNumber
            min={0}
            step={1}
            precision={4}
            value={micro / MICRO_YUAN}
            onChange={(v) => patchPolicyTier("costGuardMicroYuan", r.key, Math.round(Number(v ?? 0) * MICRO_YUAN))}
            style={{ width: 150 }}
          />
        );
      },
    },
  ];

  const bytesCell = (
    record: PayTierResourceQuotaItem,
    field: "cloudStorageBytes" | "sandboxArtifactBytes" | "sandboxWorkspaceBytes" | "sandboxArtifactQuotaBytes",
    unit: "gib" | "mib",
  ) => {
    const divisor = unit === "gib" ? GIB : MIB;
    const value = record[field] / divisor;
    if (!isAdmin) return `${value.toLocaleString("zh-CN", { maximumFractionDigits: 2 })} ${unit === "gib" ? "GiB" : "MiB"}`;
    return (
      <InputNumber
        min={0}
        step={1}
        precision={unit === "gib" ? 2 : 0}
        value={value}
        onChange={(v) => patchResource(record.tier, { [field]: Math.round(Number(v ?? 0) * divisor) })}
        addonAfter={unit === "gib" ? "GiB" : "MiB"}
        style={{ width: 150 }}
      />
    );
  };

  const countCell = (
    record: PayTierResourceQuotaItem,
    field: "sandboxAcademicRun" | "sandboxConcurrent" | "sandboxCpuSeconds" | "sandboxArtifactTtlSeconds",
    suffix: string,
  ) => {
    if (!isAdmin) return `${formatNumber(record[field])} ${suffix}`;
    return (
      <InputNumber
        min={0}
        precision={0}
        value={record[field]}
        onChange={(v) => patchResource(record.tier, { [field]: Math.round(Number(v ?? 0)) })}
        addonAfter={suffix}
        style={{ width: 150 }}
      />
    );
  };

  const ttlCell = (record: PayTierResourceQuotaItem) => {
    const days = record.sandboxArtifactTtlSeconds / DAY_SECONDS;
    if (!isAdmin) return `${days.toLocaleString("zh-CN", { maximumFractionDigits: 2 })} 天`;
    return (
      <InputNumber
        min={0}
        step={1}
        precision={2}
        value={days}
        onChange={(v) => patchResource(record.tier, { sandboxArtifactTtlSeconds: Math.round(Number(v ?? 0) * DAY_SECONDS) })}
        addonAfter="天"
        style={{ width: 150 }}
      />
    );
  };

  const resourceColumns: ColumnsType<PayTierResourceQuotaItem> = [
    {
      title: "档位",
      dataIndex: "tier",
      fixed: "left",
      width: 100,
      render: (tier: AiQuotaTier) => <Tag color={TIER_META[tier]?.color}>{TIER_META[tier]?.label ?? tier}</Tag>,
    },
    { title: "云盘容量", width: 160, render: (_: unknown, r) => bytesCell(r, "cloudStorageBytes", "gib") },
    { title: "科研运行 / 日", width: 150, render: (_: unknown, r) => countCell(r, "sandboxAcademicRun", "次") },
    { title: "并发沙箱", width: 140, render: (_: unknown, r) => countCell(r, "sandboxConcurrent", "个") },
    { title: "CPU 秒 / 日", width: 160, render: (_: unknown, r) => countCell(r, "sandboxCpuSeconds", "秒") },
    { title: "产物写入 / 日", width: 170, render: (_: unknown, r) => bytesCell(r, "sandboxArtifactBytes", "mib") },
    { title: "工作区常驻", width: 170, render: (_: unknown, r) => bytesCell(r, "sandboxWorkspaceBytes", "mib") },
    { title: "产物常驻", width: 170, render: (_: unknown, r) => bytesCell(r, "sandboxArtifactQuotaBytes", "mib") },
    { title: "产物 TTL", width: 160, render: (_: unknown, r) => ttlCell(r) },
  ];

  return (
    <Space direction="vertical" size="middle" style={{ width: "100%" }}>
      <Space style={{ width: "100%", justifyContent: "space-between" }} wrap>
        <div>
          <Typography.Title level={4} style={{ marginBottom: 4 }}>会员额度</Typography.Title>
          <Typography.Text type="secondary">
            AI 方案、AI 策略、云盘与沙箱额度统一在后台维护；app-ts / app-cloud / app-sandbox 运行时加载。
            {isAdmin
              ? " 超级管理员与支付运营可编辑并恢复默认值；修改与重置都会写入审计。"
              : " 当前角色仅可查看；编辑与恢复默认需超级管理员或支付运营。"}
          </Typography.Text>
        </div>
        <Button icon={<ReloadOutlined />} onClick={() => void load()} loading={loading}>
          刷新
        </Button>
      </Space>

      {loadError && <Alert type="error" showIcon message={loadError} />}

      <Tabs
        defaultActiveKey="plans"
        items={[
          {
            key: "plans",
            label: "AI 额度方案",
            children: (
              <Space direction="vertical" size="middle" style={{ width: "100%" }}>
                <InfoNotice
                  persistKey="quota-plans-intro"
                  message="AI 额度约束"
                  description="必须满足 5 小时 ≤ 每日 ≤ 每月，Coding Plan 轮次 ≥ 0；保存为四档全量替换。『恢复默认』会恢复 V13 出厂基线（含参考价 ¥10 / 百万 Credits），修改与恢复默认都会写入 admin_audit 与 pay-audit。"
                />
                <Card size="small">
                  <Space align="center" wrap>
                    <Typography.Text strong>参考价（元 / 百万 Credits）</Typography.Text>
                    <InputNumber
                      min={0.0001}
                      step={1}
                      precision={4}
                      value={reference}
                      disabled={!isAdmin}
                      onChange={(value) => setReference(Number(value ?? 0))}
                      style={{ width: 160 }}
                    />
                    <Typography.Text type="secondary">用于把月度 Credits 折算为展示价值，也是模型权重的分母。</Typography.Text>
                  </Space>
                </Card>
                <Card
                  size="small"
                  title="四档 Credits"
                  extra={
                    isAdmin && (
                      plans.length > 0 &&
                      <Space>
                        <Button
                          icon={<UndoOutlined />}
                          loading={resetting === "plans"}
                          onClick={() => confirmReset("plans")}
                        >
                          恢复默认
                        </Button>
                        <Button type="primary" icon={<SaveOutlined />} loading={saving === "plans"} onClick={() => void savePlans()}>
                          保存方案
                        </Button>
                      </Space>
                    )
                  }
                >
                  <Table<PayAiQuotaPlanItem>
                    rowKey="tier"
                    loading={loading}
                    columns={planColumns}
                    dataSource={plans}
                    pagination={false}
                    scroll={{ x: 1140 }}
                  />
                </Card>
              </Space>
            ),
          },
          {
            key: "policy",
            label: "AI 策略",
            children: (
              <Space direction="vertical" size="middle" style={{ width: "100%" }}>
                <InfoNotice
                  persistKey="quota-policy-intro"
                  message="AI 策略"
                  description="开关、窗口、降级、成本阈值、模型单价/权重、按次扣费和 Coding Plan 模型清单。保存或恢复默认后 app-ts 约 60 秒内生效；恢复默认会覆盖 V14 出厂基线。"
                />
                {isAdmin && policy && (
                  <Space wrap>
                    <Button type="primary" icon={<SaveOutlined />} loading={saving === "policy"} onClick={() => void savePolicy()}>
                      保存 AI 策略
                    </Button>
                    <Button
                      icon={<UndoOutlined />}
                      loading={resetting === "policy"}
                      onClick={() => confirmReset("policy")}
                    >
                      恢复默认
                    </Button>
                  </Space>
                )}
                <Card size="small" title="基础与开关" loading={!policy}>
                  {policy && (
                    <Space wrap size="large">
                      <Space>
                        <Typography.Text strong>额度门禁</Typography.Text>
                        <Switch
                          checked={policy.enabled}
                          disabled={!isAdmin}
                          onChange={(v) => setPolicy({ ...policy, enabled: v })}
                        />
                      </Space>
                      <Space>
                        <Typography.Text>5 小时窗口（分钟）</Typography.Text>
                        <InputNumber
                          min={1}
                          precision={0}
                          value={policy.fiveHourMinutes}
                          disabled={!isAdmin}
                          onChange={(v) => setPolicy({ ...policy, fiveHourMinutes: Number(v ?? 0) })}
                          style={{ width: 120 }}
                        />
                      </Space>
                      <Space>
                        <Typography.Text>桶粒度（分钟）</Typography.Text>
                        <InputNumber
                          min={1}
                          precision={0}
                          value={policy.bucketMinutes}
                          disabled={!isAdmin}
                          onChange={(v) => setPolicy({ ...policy, bucketMinutes: Number(v ?? 0) })}
                          style={{ width: 120 }}
                        />
                      </Space>
                      <Space>
                        <Typography.Text>L1 输出上限</Typography.Text>
                        <InputNumber
                          min={0}
                          precision={0}
                          value={policy.l1MaxOutputTokens}
                          disabled={!isAdmin}
                          onChange={(v) => setPolicy({ ...policy, l1MaxOutputTokens: Number(v ?? 0) })}
                          style={{ width: 130 }}
                        />
                      </Space>
                      <Space>
                        <Typography.Text strong>成本熔断</Typography.Text>
                        <Switch
                          checked={policy.costGuardEnabled}
                          disabled={!isAdmin}
                          onChange={(v) => setPolicy({ ...policy, costGuardEnabled: v })}
                        />
                      </Space>
                    </Space>
                  )}
                </Card>

                <Card size="small" title="降级与成本阈值">
                  <Table<{ key: string; label: string }>
                    rowKey="key"
                    columns={policyTierColumns}
                    dataSource={POLICY_TIERS}
                    pagination={false}
                    scroll={{ x: 700 }}
                  />
                </Card>

                <Card size="small" title="模型单价（元 / 百万 token，JSON）">
                  <Input.TextArea
                    rows={8}
                    value={pricesText}
                    disabled={!isAdmin}
                    onChange={(e) => setPricesText(e.target.value)}
                    style={{ fontFamily: "monospace" }}
                  />
                </Card>
                <Card size="small" title="模型权重覆盖（input/output 可省略，JSON）">
                  <Input.TextArea
                    rows={5}
                    value={weightsText}
                    disabled={!isAdmin}
                    onChange={(e) => setWeightsText(e.target.value)}
                    style={{ fontFamily: "monospace" }}
                  />
                </Card>
                <Card size="small" title="按次扣费（能力 → 标准 token，JSON）">
                  <Input.TextArea
                    rows={7}
                    value={kindCostText}
                    disabled={!isAdmin}
                    onChange={(e) => setKindCostText(e.target.value)}
                    style={{ fontFamily: "monospace" }}
                  />
                </Card>
                <Card size="small" title="Coding Plan 模型清单（externalModels，JSON 数组）">
                  <Input.TextArea
                    rows={4}
                    value={externalText}
                    disabled={!isAdmin}
                    onChange={(e) => setExternalText(e.target.value)}
                    style={{ fontFamily: "monospace" }}
                  />
                </Card>
              </Space>
            ),
          },
          {
            key: "resources",
            label: "云盘 / 沙箱额度",
            children: (
              <Space direction="vertical" size="middle" style={{ width: "100%" }}>
                <InfoNotice
                  persistKey="quota-resources-intro"
                  message="云盘与沙箱分档额度"
                  description="云盘容量以 GiB 编辑，沙箱产物/工作区以 MiB 编辑，TTL 以天编辑；保存为四档全量替换。沙箱额度 0 = 不限（TTL 0 = 永不过期），云盘容量必须大于 0；ProMax 的产物常驻配额与 TTL 也已纳入。『恢复默认』会恢复 V14 出厂基线。"
                />
                <Card
                  size="small"
                  title="分档资源额度"
                  extra={
                    isAdmin && (
                      resources.length > 0 &&
                      <Space>
                        <Button
                          icon={<UndoOutlined />}
                          loading={resetting === "resources"}
                          onClick={() => confirmReset("resources")}
                        >
                          恢复默认
                        </Button>
                        <Button type="primary" icon={<SaveOutlined />} loading={saving === "resources"} onClick={() => void saveResources()}>
                          保存资源额度
                        </Button>
                      </Space>
                    )
                  }
                >
                  <Table<PayTierResourceQuotaItem>
                    rowKey="tier"
                    loading={loading}
                    columns={resourceColumns}
                    dataSource={resources}
                    pagination={false}
                    scroll={{ x: 1500 }}
                  />
                </Card>
              </Space>
            ),
          },
        ]}
      />
    </Space>
  );
}
