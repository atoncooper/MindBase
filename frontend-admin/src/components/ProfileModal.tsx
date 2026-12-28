import { useEffect, useState } from "react";
import { App as AntApp, Form, Input, Modal } from "antd";
import AvatarEditor from "./AvatarEditor";
import { api } from "../api/client";
import type { AdminProfile } from "../api/types";

interface Props {
  open: boolean;
  onClose: () => void;
  onSaved: (profile: AdminProfile) => void;
  userId?: number;
}

export default function ProfileModal({ open, onClose, onSaved, userId }: Props) {
  const { message } = AntApp.useApp();
  const [form] = Form.useForm<Omit<AdminProfile, "username" | "avatar">>();
  const [profile, setProfile] = useState<AdminProfile | null>(null);
  const [avatar, setAvatar] = useState("");
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    let active = true;
    setProfile(null);
    setLoading(true);
    api.profile(userId).then((data) => {
      if (!active) return;
      setProfile(data);
      setAvatar(data.avatar);
      form.setFieldsValue(data);
    }).catch((err: unknown) => {
      if (active) message.error(err instanceof Error ? err.message : "加载个人资料失败");
    }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [open, form, message, userId]);

  const submit = async (values: Omit<AdminProfile, "username" | "avatar">) => {
    setSaving(true);
    try {
      const result = await api.updateProfile({ ...values, avatar }, userId);
      onSaved(result);
      message.success("个人资料已保存");
      onClose();
    } catch (err) {
      message.error(err instanceof Error ? err.message : "保存失败");
    } finally { setSaving(false); }
  };

  return (
    <Modal title={userId === undefined ? "个人资料" : "管理账户资料"} open={open} onCancel={onClose} onOk={() => form.submit()}
      okText="保存" cancelText="取消" confirmLoading={saving} okButtonProps={{ disabled: loading || !profile }}>
      <Form form={form} layout="vertical" onFinish={submit} disabled={loading || saving || !profile}>
        <Form.Item label="登录账号"><Input value={profile?.username ?? ""} disabled /></Form.Item>
        <Form.Item name="displayName" label="昵称" rules={[{ max: 64, message: "昵称不能超过 64 个字符" }]}>
          <Input maxLength={64} placeholder="留空时使用登录账号" />
        </Form.Item>
        <Form.Item name="email" label="邮箱" rules={[{ type: "email", message: "请输入有效邮箱" }, { max: 254 }]}>
          <Input maxLength={254} placeholder="请输入邮箱" />
        </Form.Item>
        <Form.Item name="phone" label="手机号" rules={[{ max: 32 }]}><Input maxLength={32} /></Form.Item>
        <Form.Item name="location" label="地区" rules={[{ max: 128 }]}><Input maxLength={128} /></Form.Item>
        <Form.Item name="department" label="部门" rules={[{ max: 64 }]}><Input maxLength={64} /></Form.Item>
        <Form.Item name="title" label="职位" rules={[{ max: 64 }]}><Input maxLength={64} /></Form.Item>
        <Form.Item name="bio" label="个人简介" rules={[{ max: 255 }]}><Input.TextArea maxLength={255} rows={3} /></Form.Item>
        <Form.Item label="头像">
          <AvatarEditor value={avatar} onChange={setAvatar} disabled={loading || saving || !profile} />
        </Form.Item>
      </Form>
    </Modal>
  );
}
