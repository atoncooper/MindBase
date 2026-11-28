import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Alert,
  App as AntApp,
  Button,
  Drawer,
  Form,
  Input,
  Select,
  Space,
  Switch,
  Table,
  Tag,
  Tooltip,
  Typography,
} from "antd";
import {
  ArrowDownOutlined,
  ArrowUpOutlined,
  DeleteOutlined,
  PlusOutlined,
  ReloadOutlined,
} from "@ant-design/icons";
import type { ColumnsType } from "antd/es/table";
import {
  showcaseAdminApi,
  type ShowcaseItem,
  type ShowcasePayload,
  type ShowcaseTone,
  type ShowcaseVisualKey,
} from "../api/showcase";
import { useAuth } from "../auth";
import { formatTime } from "../components/format";

/** visualKey → 中文标签（对应前端 6 个 Demo 组件）。 */
const VISUAL_KEY_META: Record<ShowcaseVisualKey, string> = {
  chat: "智能问答（对话）",
  pipeline: "知识库构建（流水线）",
  mindmap: "笔记与思维导图",
  quiz: "练习与回顾",
  cloud: "云端文档",
  graph: "知识图谱",
};

const VISUAL_KEY_OPTIONS: { value: ShowcaseVisualKey; label: string }[] = (
  Object.keys(VISUAL_KEY_META) as ShowcaseVisualKey[]
).map((value) => ({ value, label: VISUAL_KEY_META[value] }));

const TONE_META: Record<ShowcaseTone, string> = { light: "浅色", gray: "灰色" };

const TONE_OPTIONS: { value: ShowcaseTone; label: string }[] = [
  { value: "light", label: "浅色（light）" },
  { value: "gray", label: "灰色（gray）" },
];

const MAX_BULLETS = 8;

interface ShowcaseFormValues {
  key: string;
  eyebrow: string;
  title: string;
  description: string;
  bullets: string[];
  visualKey: ShowcaseVisualKey;
  ctaLabel?: string;
  ctaHref?: string;
  tone: ShowcaseTone;
  flip: boolean;
  enabled: boolean;
}

function errorMessage(err: unknown, fallback: string): string {
  return err instanceof Error ? err.message : fallback;
}

/** 由现有行生成 PUT 请求体（启用开关 / 排序之外的字段原样回传）。 */
function rowPayload(row: ShowcaseItem, overrides: Partial<ShowcasePayload> = {}): ShowcasePayload {
  return {
    key: row.key,
    eyebrow: row.eyebrow,
    title: row.title,
    description: row.description,
    bullets: row.bullets ?? [],
    visualKey: row.visualKey,
    ctaLabel: row.ctaLabel ?? "",
    ctaHref: row.ctaHref ?? "",
    tone: row.tone,
    flip: row.flip,
    enabled: row.enabled,
    sortOrder: row.sortOrder,
    ...overrides,
  };
}

/**
 * 首页展品管理：管理首页 / 登录后首页的展示版块。
 * 排序用「上移 / 下移」按钮提交完整 id 顺序（POST /reorder）；key 仅创建时可改，
 * 渲染与公开 API 由前端 FeatureShowcase 消费。viewer 只读。
 */
export default function Showcase() {
  const { me } = useAuth();
  const isAdmin = me?.role === "admin";
  const { message, modal } = AntApp.useApp();

  const [items, setItems] = useState<ShowcaseItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [reloadToken, setReloadToken] = useState(0);
  const [saving, setSaving] = useState(false);
  const [reordering, setReordering] = useState(false);

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [editTarget, setEditTarget] = useState<ShowcaseItem | null>(null);
  const [form] = Form.useForm<ShowcaseFormValues>();
  const watchedBullets = Form.useWatch("bullets", form) as string[] | undefined;

  const rows = useMemo(
    () => [...items].sort((a, b) => a.sortOrder - b.sortOrder || a.id - b.id),
    [items],
  );

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await showcaseAdminApi.list();
      setItems(res.items ?? []);
    } catch (err) {
      message.error(errorMessage(err, "加载展品失败"));
    } finally {
      setLoading(false);
    }
  }, [message]);

  useEffect(() => {
    void load();
  }, [load, reloadToken]);

  // 打开抽屉时回填表单。
  useEffect(() => {
    if (!drawerOpen) return;
    if (editTarget) {
      form.setFieldsValue({
        key: editTarget.key,
        eyebrow: editTarget.eyebrow,
        title: editTarget.title,
        description: editTarget.description,
        bullets: editTarget.bullets?.length ? editTarget.bullets : [""],
        visualKey: editTarget.visualKey,
        ctaLabel: editTarget.ctaLabel ?? "",
        ctaHref: editTarget.ctaHref ?? "",
        tone: editTarget.tone,
        flip: editTarget.flip,
        enabled: editTarget.enabled,
      });
    } else {
      form.setFieldsValue({
        key: "",
        eyebrow: "",
        title: "",
        description: "",
        bullets: [""],
        visualKey: "chat",
        ctaLabel: "",
        ctaHref: "",
        tone: "light",
        flip: false,
        enabled: true,
      });
    }
  }, [drawerOpen, editTarget, form]);

  const openCreate = () => {
    setEditTarget(null);
    setDrawerOpen(true);
  };

  const openEdit = (row: ShowcaseItem) => {
    setEditTarget(row);
    setDrawerOpen(true);
  };

  const closeDrawer = () => {
    setDrawerOpen(false);
    setEditTarget(null);
    form.resetFields();
  };

  const submit = async () => {
    const values = await form.validateFields().catch(() => null);
    if (!values) return;
    const payload: ShowcasePayload = {
      key: values.key.trim(),
      eyebrow: values.eyebrow.trim(),
      title: values.title.trim(),
      description: values.description.trim(),
      bullets: (values.bullets ?? []).map((b) => b.trim()).filter(Boolean),
      visualKey: values.visualKey,
      ctaLabel: values.ctaLabel?.trim() ?? "",
      ctaHref: values.ctaHref?.trim() ?? "",
      tone: values.tone,
      flip: Boolean(values.flip),
      enabled: Boolean(values.enabled),
    };
    setSaving(true);
    try {
      if (editTarget) {
        await showcaseAdminApi.update(editTarget.id, { ...payload, sortOrder: editTarget.sortOrder });
        message.success(`展品 ${payload.key} 已更新`);
      } else {
        await showcaseAdminApi.create(payload);
        message.success(`展品 ${payload.key} 已创建`);
      }
      closeDrawer();
      setReloadToken((t) => t + 1);
    } catch (err) {
      message.error(errorMessage(err, editTarget ? "更新展品失败" : "创建展品失败"));
    } finally {
      setSaving(false);
    }
  };

  const move = async (index: number, direction: -1 | 1) => {
    const targetIndex = index + direction;
    if (targetIndex < 0 || targetIndex >= rows.length) return;
    const next = [...rows];
    [next[index], next[targetIndex]] = [next[targetIndex], next[index]];
    const previous = items;
    setItems(next);
    setReordering(true);
    try {
      await showcaseAdminApi.reorder(next.map((row) => row.id));
      setReloadToken((t) => t + 1);
    } catch (err) {
      setItems(previous);
      message.error(errorMessage(err, "调整顺序失败"));
    } finally {
      setReordering(false);
    }
  };

  const toggleEnabled = async (row: ShowcaseItem, enabled: boolean) => {
    setSaving(true);
    try {
      await showcaseAdminApi.update(row.id, rowPayload(row, { enabled }));
      message.success(`展品 ${row.key} 已${enabled ? "启用" : "停用"}`);
      setReloadToken((t) => t + 1);
    } catch (err) {
      message.error(errorMessage(err, "切换展品状态失败"));
    } finally {
      setSaving(false);
    }
  };

  const confirmDelete = (row: ShowcaseItem) => {
    modal.confirm({
      title: `确认删除展品「${row.title.split("\n")[0]}」？`,
      content: "删除后首页将不再展示该版块；如需临时下线请改用「停用」。",
      okText: "确认删除",
      okButtonProps: { danger: true },
      cancelText: "取消",
      onOk: async () => {
        try {
          await showcaseAdminApi.remove(row.id);
          message.success("展品已删除");
          setReloadToken((t) => t + 1);
        } catch (err) {
          message.error(errorMessage(err, "删除展品失败"));
          throw err;
        }
      },
    });
  };

  const columns: ColumnsType<ShowcaseItem> = [
    {
      title: "排序",
      dataIndex: "sortOrder",
      width: 70,
      align: "center",
      render: (v: number) => <Typography.Text type="secondary">{v}</Typography.Text>,
    },
    {
      title: "顺序",
      key: "reorder",
      width: 92,
      align: "center",
      render: (_, _row, index) => (
        <Space size={0}>
          <Tooltip title="上移">
            <Button
              size="small"
              type="text"
              icon={<ArrowUpOutlined />}
              disabled={!isAdmin || reordering || index === 0}
              onClick={() => void move(index, -1)}
            />
          </Tooltip>
          <Tooltip title="下移">
            <Button
              size="small"
              type="text"
              icon={<ArrowDownOutlined />}
              disabled={!isAdmin || reordering || index === rows.length - 1}
              onClick={() => void move(index, 1)}
            />
          </Tooltip>
        </Space>
      ),
    },
    {
      title: "展品",
      key: "title",
      ellipsis: true,
      render: (_, row) => (
        <div>
          <Typography.Text strong>{row.title.split("\n")[0]}</Typography.Text>
          <div>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              {row.eyebrow || "-"} · key: {row.key}
            </Typography.Text>
          </div>
        </div>
      ),
    },
    {
      title: "视觉演示",
      dataIndex: "visualKey",
      width: 150,
      render: (v: ShowcaseVisualKey) => <Tag color="blue">{VISUAL_KEY_META[v] ?? v}</Tag>,
    },
    {
      title: "样式",
      key: "tone",
      width: 110,
      render: (_, row) => (
        <Space size={4} wrap>
          <Tag>{TONE_META[row.tone] ?? row.tone}</Tag>
          {row.flip ? <Tag color="purple">左右反转</Tag> : null}
        </Space>
      ),
    },
    {
      title: "CTA",
      key: "cta",
      width: 160,
      ellipsis: true,
      render: (_, row) =>
        row.ctaLabel ? (
          <div style={{ fontSize: 13 }}>
            <div>{row.ctaLabel}</div>
            <Typography.Text type="secondary" style={{ fontSize: 12 }} ellipsis>
              {row.ctaHref || "（无链接）"}
            </Typography.Text>
          </div>
        ) : (
          <Typography.Text type="secondary">无</Typography.Text>
        ),
    },
    {
      title: "启用",
      dataIndex: "enabled",
      width: 80,
      align: "center",
      render: (v: boolean, row) => (
        <Switch
          size="small"
          checked={v}
          disabled={!isAdmin || saving}
          onChange={(checked) => void toggleEnabled(row, checked)}
        />
      ),
    },
    { title: "更新时间", dataIndex: "updatedAt", width: 170, render: (v: string | null) => formatTime(v) },
    {
      title: "操作",
      key: "action",
      width: 140,
      fixed: "right",
      render: (_, row) =>
        isAdmin ? (
          <Space size={4}>
            <Button size="small" onClick={() => openEdit(row)}>
              编辑
            </Button>
            <Button size="small" danger onClick={() => confirmDelete(row)}>
              删除
            </Button>
          </Space>
        ) : (
          <Typography.Text type="secondary">只读</Typography.Text>
        ),
    },
  ];

  return (
    <div>
      <Alert
        type="info"
        showIcon
        style={{ marginBottom: 16 }}
        message="首页展品"
        description="维护首页 / 登录后首页的展示版块（标题、描述、要点、视觉演示、CTA、顺序、上下架）。前台通过公开只读 API 加载；加载失败或没有启用的展品时回退内置静态文案。"
      />

      <Space wrap style={{ marginBottom: 16 }}>
        {isAdmin ? (
          <Button type="primary" icon={<PlusOutlined />} onClick={openCreate}>
            新建展品
          </Button>
        ) : (
          <Tag>只读角色，仅可查看</Tag>
        )}
        <Button icon={<ReloadOutlined />} onClick={() => setReloadToken((t) => t + 1)}>
          刷新
        </Button>
        {rows.length > 0 ? (
          <Typography.Text type="secondary">共 {rows.length} 个展品</Typography.Text>
        ) : null}
      </Space>

      <Table<ShowcaseItem>
        rowKey="id"
        columns={columns}
        dataSource={rows}
        loading={loading}
        scroll={{ x: 1200 }}
        locale={{ emptyText: "暂无展品；前台将回退内置静态文案" }}
        pagination={false}
      />

      <Drawer
        title={editTarget ? `编辑展品 · ${editTarget.key}` : "新建展品"}
        width={640}
        open={drawerOpen}
        onClose={closeDrawer}
        footer={
          <Space style={{ display: "flex", justifyContent: "flex-end" }}>
            <Button onClick={closeDrawer}>取消</Button>
            <Button type="primary" loading={saving} onClick={() => void submit()}>
              {editTarget ? "保存" : "创建"}
            </Button>
          </Space>
        }
      >
        <Form<ShowcaseFormValues> form={form} layout="vertical" autoComplete="off">
          <Form.Item
            name="key"
            label="Key（slug）"
            extra={editTarget ? "创建后不可修改" : "小写字母 / 数字 / 短横线，例如 chat-qa"}
            rules={[
              { required: true, message: "key 必填" },
              { pattern: /^[a-z0-9]+(?:-[a-z0-9]+)*$/, message: "仅小写字母、数字与短横线" },
              { max: 64, message: "key 不能超过 64 个字符" },
            ]}
          >
            <Input disabled={Boolean(editTarget)} placeholder="例如 chat-qa" />
          </Form.Item>
          <Form.Item
            name="eyebrow"
            label="眉题（eyebrow）"
            rules={[
              { required: true, message: "眉题必填" },
              { max: 64, message: "眉题不能超过 64 个字符" },
            ]}
          >
            <Input placeholder="例如 智能问答" />
          </Form.Item>
          <Form.Item
            name="title"
            label="标题"
            extra="换行会作为前台标题中的换行显示"
            rules={[
              { required: true, message: "标题必填" },
              { max: 255, message: "标题不能超过 255 个字符" },
            ]}
          >
            <Input.TextArea rows={2} maxLength={255} showCount placeholder="支持换行，前台按行断行" />
          </Form.Item>
          <Form.Item
            name="description"
            label="描述"
            rules={[
              { required: true, message: "描述必填" },
              { max: 1000, message: "描述不能超过 1000 个字符" },
            ]}
          >
            <Input.TextArea rows={4} maxLength={1000} showCount />
          </Form.Item>
          <Form.Item label="要点（最多 8 条，每条 200 字）" required>
            <Form.List name="bullets">
              {(fields, { add, remove }) => (
                <>
                  {fields.map(({ key, name, ...restField }) => (
                    <Space key={key} align="baseline" style={{ display: "flex", marginBottom: 8 }}>
                      <Form.Item
                        {...restField}
                        name={name}
                        style={{ flex: 1, marginBottom: 0 }}
                        rules={[
                          { required: true, message: "请填写要点或删除该行" },
                          { max: 200, message: "单条要点不能超过 200 个字符" },
                        ]}
                      >
                        <Input placeholder={`要点 ${name + 1}`} maxLength={200} />
                      </Form.Item>
                      <Button
                        type="text"
                        danger
                        icon={<DeleteOutlined />}
                        onClick={() => remove(name)}
                        aria-label="删除要点"
                      />
                    </Space>
                  ))}
                  <Button
                    type="dashed"
                    block
                    icon={<PlusOutlined />}
                    disabled={(watchedBullets?.length ?? 0) >= MAX_BULLETS}
                    onClick={() => add("")}
                  >
                    添加要点（{watchedBullets?.length ?? 0}/{MAX_BULLETS}）
                  </Button>
                </>
              )}
            </Form.List>
          </Form.Item>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "0 12px" }}>
            <Form.Item name="visualKey" label="视觉演示" rules={[{ required: true, message: "请选择视觉演示" }]}>
              <Select options={VISUAL_KEY_OPTIONS} />
            </Form.Item>
            <Form.Item name="tone" label="底色" rules={[{ required: true, message: "请选择底色" }]}>
              <Select options={TONE_OPTIONS} />
            </Form.Item>
            <Form.Item name="ctaLabel" label="CTA 文案">
              <Input placeholder="例如 开始提问（留空则不显示 CTA 按钮）" maxLength={64} />
            </Form.Item>
            <Form.Item
              name="ctaHref"
              label="CTA 链接"
              extra="站内路径（以 / 开头）或 http(s) 地址；登录用户点击 CTA 时使用"
              rules={[
                { required: true, message: "CTA 链接必填" },
                { max: 255, message: "CTA 链接不能超过 255 个字符" },
                {
                  pattern: /^(\/|https?:\/\/)/,
                  message: "CTA 链接必须是站内路径（以 / 开头）或 http(s) 地址",
                },
              ]}
            >
              <Input placeholder="例如 /chat" maxLength={255} />
            </Form.Item>
          </div>
          <Space size={32} wrap>
            <Form.Item name="flip" label="左右反转" valuePropName="checked" style={{ marginBottom: 0 }}>
              <Switch checkedChildren="反转" unCheckedChildren="默认" />
            </Form.Item>
            <Form.Item name="enabled" label="启用" valuePropName="checked" style={{ marginBottom: 0 }}>
              <Switch checkedChildren="启用" unCheckedChildren="停用" />
            </Form.Item>
          </Space>
        </Form>
      </Drawer>
    </div>
  );
}
