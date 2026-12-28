import { useCallback, useEffect, useState } from "react";
import { Alert, App as AntApp, Button, Card, Form, Input, Space, Spin, Tag, Typography } from "antd";
import { SafetyOutlined } from "@ant-design/icons";
import { useOutletContext } from "react-router-dom";
import { api } from "../api/client";
import type { AdminProfile } from "../api/types";
import { useAuth } from "../auth";
import AvatarEditor from "../components/AvatarEditor";
import ChangePasswordModal from "../components/ChangePasswordModal";
import { normalizeRole, ROLE_META } from "../roles";

type ProfileValues = Omit<AdminProfile, "username" | "avatar">;
type LayoutContext = { onProfileSaved: (profile: AdminProfile) => void };

export default function Profile() {
  const { message } = AntApp.useApp();
  const { me } = useAuth();
  const { onProfileSaved } = useOutletContext<LayoutContext>();
  const [form] = Form.useForm<ProfileValues>();
  const [profile, setProfile] = useState<AdminProfile | null>(null);
  const [avatar, setAvatar] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [passwordOpen, setPasswordOpen] = useState(false);
  const role = ROLE_META[normalizeRole(me?.role)];

  const load = useCallback(async () => {
    setLoading(true); setError("");
    try {
      const data = await api.profile();
      setProfile(data); setAvatar(data.avatar); form.setFieldsValue(data);
    } catch (err) { setError(err instanceof Error ? err.message : "加载个人资料失败"); }
    finally { setLoading(false); }
  }, [form]);
  useEffect(() => { void load(); }, [load]);

  const reset = () => {
    if (!profile) return;
    form.setFieldsValue(profile); setAvatar(profile.avatar);
  };
  const save = async (values: ProfileValues) => {
    setSaving(true);
    try {
      const data = await api.updateProfile({ ...values, avatar });
      setProfile(data); setAvatar(data.avatar); form.setFieldsValue(data);
      onProfileSaved(data); message.success("个人资料已保存");
    } catch (err) { message.error(err instanceof Error ? err.message : "保存个人资料失败"); }
    finally { setSaving(false); }
  };
  return <div style={{ maxWidth: 1120, margin: "0 auto" }}>
    <div style={{ marginBottom: 24 }}>
      <Typography.Title level={3} style={{ margin: 0 }}>个人中心</Typography.Title>
      <Typography.Paragraph type="secondary" style={{ margin: "6px 0 0" }}>管理你的个人资料和账户安全设置。</Typography.Paragraph>
    </div>
    {error && <Alert type="error" showIcon message="无法加载个人资料" description={error} action={<Button size="small" onClick={() => void load()}>重试</Button>} style={{ marginBottom: 16 }} />}
    <Spin spinning={loading}>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 320px), 1fr))", gap: 20, alignItems: "start" }}>
        <Card title="个人资料" extra={<Typography.Text type="secondary">仅展示你填写的信息</Typography.Text>}>
          <Form form={form} layout="vertical" onFinish={save} disabled={!profile || loading || saving}>
            <Form.Item label="头像"><AvatarEditor value={avatar} onChange={setAvatar} disabled={!profile || loading || saving} /></Form.Item>
            <Form.Item label="登录账号" extra="登录账号由超级管理员管理。"><Input value={profile?.username ?? ""} disabled /></Form.Item>
            <Form.Item name="displayName" label="昵称" rules={[{ max: 64, message: "昵称不能超过 64 个字符" }]}><Input maxLength={64} placeholder="留空时使用登录账号" /></Form.Item>
            <Form.Item name="email" label="邮箱" rules={[{ type: "email", message: "请输入有效邮箱" }, { max: 254 }]}><Input maxLength={254} placeholder="填写联系邮箱" autoComplete="email" /></Form.Item>
            <Form.Item name="phone" label="手机号" rules={[{ max: 32, message: "手机号不能超过 32 个字符" }]}><Input maxLength={32} placeholder="填写联系电话" autoComplete="tel" /></Form.Item>
            <Form.Item name="location" label="地区" rules={[{ max: 128, message: "地区不能超过 128 个字符" }]}><Input maxLength={128} placeholder="例如：上海" /></Form.Item>
            <Form.Item name="department" label="部门" rules={[{ max: 64 }]}><Input maxLength={64} placeholder="填写所属部门" /></Form.Item>
            <Form.Item name="title" label="职位" rules={[{ max: 64 }]}><Input maxLength={64} placeholder="填写职位" /></Form.Item>
            <Form.Item name="bio" label="个人简介" rules={[{ max: 255 }]}><Input.TextArea rows={3} maxLength={255} showCount placeholder="简单介绍自己或负责的工作" /></Form.Item>
            <Space><Button type="primary" htmlType="submit" loading={saving}>保存资料</Button><Button onClick={reset}>恢复已保存的资料</Button></Space>
          </Form>
        </Card>
        <div style={{ display: "grid", gap: 20 }}>
          <Card title="账户权限">
            <Space direction="vertical" size={10}>
              <Tag color={role.color}>{role.label}</Tag>
              <Typography.Text type="secondary">{role.description}</Typography.Text>
            </Space>
          </Card>
          <Card title={<Space><SafetyOutlined />账户安全</Space>}>
            <Typography.Paragraph type="secondary">定期更新密码，有助于保护你的管理账户。</Typography.Paragraph>
            <Button onClick={() => setPasswordOpen(true)}>修改密码</Button>
          </Card>
        </div>
      </div>
    </Spin>
    <ChangePasswordModal open={passwordOpen} onClose={() => setPasswordOpen(false)} />
  </div>;
}
