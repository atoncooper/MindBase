import { useEffect, useState } from "react";
import { Alert, Button, Card, Form, Input, Result, Spin, Typography } from "antd";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { activationApi, type ActivationInfo } from "../api/accounts";
import InfoNotice from "../components/InfoNotice";
import { PASSWORD_HINT, passwordPolicyValidator } from "../components/password-policy";
import { formatTime } from "../components/format";
import { normalizeRole, ROLE_META } from "../roles";

type PageState =
  | { kind: "loading" }
  | { kind: "invalid"; message: string }
  | { kind: "ready"; info: ActivationInfo }
  | { kind: "done" };

interface FormValues {
  password: string;
  confirm: string;
}

/**
 * 公开激活页（/activate?token=...，位于 AuthGuard 之外）：
 * 邀请激活链接的落地页 —— 先校验 token 并展示待激活账户信息，设置密码后
 * 跳转登录。无效 / 过期 token 明确提示，不进入表单。
 */
export default function Activation() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const token = params.get("token")?.trim() ?? "";

  const [state, setState] = useState<PageState>({ kind: "loading" });
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    if (!token) {
      setState({ kind: "invalid", message: "激活链接缺少 token 参数，请向管理员重新获取邀请链接。" });
      return;
    }
    setState({ kind: "loading" });
    activationApi
      .validate(token)
      .then((info) => {
        if (!cancelled) setState({ kind: "ready", info });
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setState({
            kind: "invalid",
            message: err instanceof Error ? err.message : "激活链接无效或已过期",
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [token]);

  // 成功态短暂停留后跳转登录页（也给用户一个明确的成功反馈）。
  useEffect(() => {
    if (state.kind !== "done") return undefined;
    const timer = window.setTimeout(() => navigate("/login", { replace: true }), 1800);
    return () => window.clearTimeout(timer);
  }, [state.kind, navigate]);

  const submit = async (values: FormValues) => {
    if (submitting) return;
    setError(null);
    setSubmitting(true);
    try {
      await activationApi.activate(token, values.password);
      setState({ kind: "done" });
    } catch (err) {
      setError(err instanceof Error ? err.message : "激活失败，请稍后重试或联系管理员");
    } finally {
      setSubmitting(false);
    }
  };

  if (state.kind === "loading") {
    return (
      <div style={{ minHeight: "100vh", display: "grid", placeItems: "center", background: "#f5f5f7" }}>
        <Spin tip="正在校验激活链接…" size="large" />
      </div>
    );
  }

  if (state.kind === "invalid") {
    return (
      <div style={{ minHeight: "100vh", display: "grid", placeItems: "center", background: "#f5f5f7", padding: 24 }}>
        <Result
          status="warning"
          title="激活链接无效或已过期"
          subTitle={state.message}
          extra={
            <Link to="/login">
              <Button type="primary">返回登录</Button>
            </Link>
          }
        />
      </div>
    );
  }

  if (state.kind === "done") {
    return (
      <div style={{ minHeight: "100vh", display: "grid", placeItems: "center", background: "#f5f5f7", padding: 24 }}>
        <Result
          status="success"
          title="密码设置成功"
          subTitle="账户已激活，即将跳转到登录页…"
          extra={
            <Button type="primary" onClick={() => navigate("/login", { replace: true })}>
              立即登录
            </Button>
          }
        />
      </div>
    );
  }

  const { info } = state;
  return (
    <div style={{ minHeight: "100vh", display: "grid", placeItems: "center", background: "#f5f5f7", padding: 24 }}>
      <Card style={{ width: "100%", maxWidth: 460 }}>
        <div style={{ marginBottom: 20 }}>
          <h2 style={{ margin: 0, fontSize: 22 }}>激活管理员账户</h2>
          <Typography.Text type="secondary">设置登录密码后即可进入 MindBase 管理后台</Typography.Text>
        </div>

        <InfoNotice
          style={{ marginBottom: 20 }}
          message={
            <span>
              {info.displayName || info.username}
              <Typography.Text type="secondary" style={{ marginLeft: 8 }}>
                {info.username}
              </Typography.Text>
            </span>
          }
          description={
            <div style={{ fontSize: 13, lineHeight: 1.8 }}>
              <div>
                角色：{ROLE_META[normalizeRole(info.role)].label}（{info.role}）—
                {ROLE_META[normalizeRole(info.role)].description}
              </div>
              {info.email ? <div>邮箱：{info.email}</div> : null}
              <div>链接有效期至：{formatTime(info.expiresAt)}</div>
            </div>
          }
        />

        <Form<FormValues> layout="vertical" onFinish={(values) => void submit(values)} autoComplete="off">
          <Form.Item
            name="password"
            label="新密码"
            extra={<span style={{ fontSize: 12 }}>{PASSWORD_HINT}</span>}
            rules={[{ validator: passwordPolicyValidator(info.username) }]}
          >
            <Input.Password placeholder="设置登录密码" autoComplete="new-password" autoFocus />
          </Form.Item>
          <Form.Item
            name="confirm"
            label="确认密码"
            dependencies={["password"]}
            rules={[
              { required: true, message: "请再次输入密码" },
              ({ getFieldValue }) => ({
                validator(_, value: string | undefined) {
                  if (!value || getFieldValue("password") === value) return Promise.resolve();
                  return Promise.reject(new Error("两次输入的密码不一致"));
                },
              }),
            ]}
          >
            <Input.Password placeholder="再次输入密码" autoComplete="new-password" />
          </Form.Item>
          {error ? (
            <Alert type="error" showIcon message={error} style={{ marginBottom: 16 }} />
          ) : null}
          <Button type="primary" htmlType="submit" block loading={submitting}>
            设置密码并激活
          </Button>
        </Form>

        <div style={{ marginTop: 16, textAlign: "center" }}>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            激活后该链接立即失效；如链接已过期，请联系管理员重新发送。
          </Typography.Text>
        </div>
      </Card>
    </div>
  );
}
