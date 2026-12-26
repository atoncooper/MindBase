import { useState } from "react";
import { App as AntApp, Button, Form, Input } from "antd";
import { LockOutlined, UserOutlined } from "@ant-design/icons";
import { Navigate, useNavigate } from "react-router-dom";
import { api } from "../api/client";
import { setMe, useAuth } from "../auth";
import type { LoginResult } from "../api/types";
import ChangePasswordModal from "../components/ChangePasswordModal";

export default function Login() {
  const navigate = useNavigate();
  const { message } = AntApp.useApp();
  const { status } = useAuth();
  const [loading, setLoading] = useState(false);
  const [forcePwd, setForcePwd] = useState<LoginResult | null>(null);

  if (status === "authed" && !forcePwd) {
    return <Navigate to="/shares" replace />;
  }

  const submit = async (values: { username: string; password: string }) => {
    setLoading(true);
    try {
      const result = await api.login(values.username, values.password);
      setMe(result);
      if (result.mustChangePassword) {
        // First login must rotate the seeded password before entering the console.
        setForcePwd(result);
      } else {
        navigate("/shares", { replace: true });
      }
    } catch (err) {
      message.error(err instanceof Error ? err.message : "登录失败，请稍后重试");
    } finally {
      setLoading(false);
    }
  };

  return (
    <main className="login-page">
      <div className="login-shell">
        <aside className="login-brand">
          <div className="login-brand-name"><span className="login-mark">M</span><span>MindBase <small>管理后台</small></span></div>
          <div className="login-brand-content">
            <div className="login-art" aria-hidden="true">
              <svg viewBox="0 0 420 230" fill="none">
                <path d="M41 160H143L197 105H291L369 39M143 160L201 198H324M197 105L141 47H82" stroke="currentColor" strokeWidth="1.5" />
                <circle cx="41" cy="160" r="5" fill="currentColor" />
                <circle cx="82" cy="47" r="5" fill="currentColor" />
                <circle cx="369" cy="39" r="5" fill="currentColor" />
                <circle cx="324" cy="198" r="5" fill="currentColor" />
                <circle cx="143" cy="160" r="10" fill="#C8D9EB" />
                <circle cx="197" cy="105" r="16" fill="#FFFFFF" />
                <circle cx="291" cy="105" r="10" fill="#C8D9EB" />
                <circle cx="201" cy="198" r="7" fill="#C8D9EB" />
              </svg>
            </div>
            <h1>让管理更从容。</h1>
            <p>在一个地方，管理 MindBase 的日常事务。</p>
          </div>
          <div className="login-brand-foot">MindBase 管理工作台</div>
        </aside>

        <section className="login-panel" aria-labelledby="login-title">
          <div className="login-panel-head">
            <div className="login-mobile-brand"><span className="login-mark">M</span><span>MindBase 管理后台</span></div>
            <h2 id="login-title">欢迎回来</h2>
            <p>登录管理后台，继续你的工作。</p>
          </div>
          <Form layout="vertical" requiredMark={false} onFinish={submit} autoComplete="off" size="large">
            <Form.Item
              label="用户名"
              name="username"
              rules={[{ required: true, message: "请输入用户名" }]}
            >
              <Input prefix={<UserOutlined />} placeholder="请输入用户名" autoFocus autoComplete="username" />
            </Form.Item>
            <Form.Item
              label="密码"
              name="password"
              rules={[{ required: true, message: "请输入密码" }]}
            >
              <Input.Password
                prefix={<LockOutlined />}
                placeholder="请输入密码"
                autoComplete="current-password"
              />
            </Form.Item>
            <Button type="primary" htmlType="submit" block loading={loading}>
              登录管理后台
            </Button>
          </Form>
          <div className="login-hint">
            首次登录后，请按提示修改初始密码。
          </div>
        </section>
      </div>
      {forcePwd ? (
        <ChangePasswordModal
          mandatory
          open
          onClose={() => {
            setForcePwd(null);
            navigate("/shares", { replace: true });
          }}
        />
      ) : null}
    </main>
  );
}
