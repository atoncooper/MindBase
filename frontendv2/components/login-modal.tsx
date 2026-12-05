"use client";

import { useState, useEffect } from "react";
import { createPortal } from "react-dom";
import Link from "next/link";
import { motion, AnimatePresence } from "framer-motion";
import { X } from "lucide-react";
import {
  authApi,
  attestDevice,
  type CaptchaValue,
  type UserInfo,
  type AuthFeatures,
} from "@/lib/api";
import { CaptchaField } from "@/components/captcha-field";

type AccountView = "password" | "register";

interface LoginModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSuccess: (sessionToken: string, user: UserInfo) => void;
  /** 账号区初始视图（password / register） */
  initialMode?: AccountView;
}

const isEmail = (v: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.trim());

export function LoginModal({ isOpen, onClose, onSuccess, initialMode }: LoginModalProps) {
  const [accountView, setAccountView] = useState<AccountView>("password");

  // 账号表单共享状态
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [features, setFeatures] = useState<AuthFeatures | null>(null);
  const [googleLoading, setGoogleLoading] = useState(false);
  const [googleError, setGoogleError] = useState("");

  // 注册（邮箱验证码）
  const [regEmail, setRegEmail] = useState("");
  const [regPassword, setRegPassword] = useState("");
  const [regCode, setRegCode] = useState("");
  const [regSending, setRegSending] = useState(false);
  const [regCooldown, setRegCooldown] = useState(0);

  // Captcha state — bumping captchaKey remounts CaptchaField, fetching a
  // fresh image (each attempt consumes the captcha server-side).
  const [captcha, setCaptcha] = useState<CaptchaValue>({ captcha_id: "", captcha_code: "" });
  const [captchaKey, setCaptchaKey] = useState(0);

  // Probe feature flags on modal open (Google / email registration visibility).
  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;
    const t = setTimeout(async () => {
      try {
        const feats = await authApi.getFeatures().catch(() => null);
        if (!cancelled && feats) setFeatures(feats);
      } catch {
        /* probes are best-effort */
      }
    }, 0);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [isOpen]);

  // Apply requested entry view each time the modal opens.
  useEffect(() => {
    if (!isOpen) return;
    const t = setTimeout(() => {
      setAccountView(initialMode ?? "password");
    }, 0);
    return () => clearTimeout(t);
  }, [isOpen, initialMode]);

  // Verification-code send cooldown.
  useEffect(() => {
    if (regCooldown <= 0) return;
    const t = setInterval(() => setRegCooldown((v) => Math.max(0, v - 1)), 1000);
    return () => clearInterval(t);
  }, [regCooldown]);

  // Reset on close.
  useEffect(() => {
    if (!isOpen) {
      setError("");
      setGoogleError("");
      setCaptcha({ captcha_id: "", captcha_code: "" });
      setCaptchaKey((k) => k + 1);
      setEmail("");
      setPassword("");
      setRegEmail("");
      setRegPassword("");
      setRegCode("");
      setRegCooldown(0);
    }
  }, [isOpen]);

  // ── 邮箱密码登录 ────────────────────────────────────────────────

  const handlePasswordLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    if (!isEmail(email)) {
      setError("请输入有效的邮箱地址");
      return;
    }
    setLoading(true);
    try {
      const res = await authApi.login(email.trim(), password, undefined, captcha);
      onSuccess(res.session_token, res.user_info);
    } catch (err) {
      setError(err instanceof Error ? err.message : "登录失败，请重试");
      // Captcha is consumed by every attempt — fetch a fresh one.
      setCaptchaKey((k) => k + 1);
    } finally {
      setLoading(false);
    }
  };

  // ── 邮箱注册（验证码验证所有权，注册即登录） ────────────────────

  const sendRegisterCode = async () => {
    if (!isEmail(regEmail) || regCooldown > 0) return;
    setError("");
    setRegSending(true);
    try {
      // 设备证明（防脚本刷邮件）：挑战 → 指纹 → 票据，人类无感
      const attest = await attestDevice("register_send");
      await authApi.registerSendEmailCode(regEmail.trim(), captcha, attest);
      setRegCooldown(60);
    } catch (err) {
      setError(err instanceof Error ? err.message : "发送失败");
      // The captcha was consumed regardless of outcome.
      setCaptchaKey((k) => k + 1);
    } finally {
      setRegSending(false);
    }
  };

  const handleRegister = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    if (!isEmail(regEmail)) {
      setError("请输入有效的邮箱地址");
      return;
    }
    setLoading(true);
    try {
      const res = await authApi.registerEmail({
        email: regEmail.trim(),
        password: regPassword,
        code: regCode.trim(),
        captcha_id: captcha.captcha_id,
        captcha_code: captcha.captcha_code,
      });
      onSuccess(res.session_token, res.user_info);
    } catch (err) {
      setError(err instanceof Error ? err.message : "注册失败，请重试");
      setCaptchaKey((k) => k + 1);
    } finally {
      setLoading(false);
    }
  };

  // Google OAuth popup: the callback page posts the resulting session token
  // back to this window. No token is ever placed in the parent URL.
  useEffect(() => {
    if (!isOpen) return;
    const handler = (ev: MessageEvent) => {
      if (ev.origin !== window.location.origin) return;
      const data = ev.data as {
        source?: string;
        sessionToken?: string;
        user?: UserInfo;
        error?: string;
      } | null;
      if (!data || data.source !== "google-callback") return;
      setGoogleLoading(false);
      if (data.error) {
        setGoogleError(data.error);
        return;
      }
      if (data.sessionToken && data.user) {
        onSuccess(data.sessionToken, data.user);
      }
    };
    window.addEventListener("message", handler);
    return () => window.removeEventListener("message", handler);
  }, [isOpen, onSuccess]);

  const startGoogleLogin = async () => {
    setGoogleError("");
    setGoogleLoading(true);
    try {
      const options = await authApi.googleOptions("login");
      if (!options.enabled || !options.url) {
        setGoogleError("Google 登录尚未配置");
        return;
      }
      const popup = window.open(
        options.url,
        "mindbase-google-oauth",
        "popup=yes,width=520,height=680,resizable=yes,scrollbars=yes",
      );
      if (!popup) {
        setGoogleError("浏览器阻止了登录弹窗，请允许弹窗后重试");
        setGoogleLoading(false);
      }
    } catch (err) {
      setGoogleError(err instanceof Error ? err.message : "Google 登录启动失败");
      setGoogleLoading(false);
    }
  };

  if (!isOpen || typeof document === "undefined") return null;

  const registerEnabled = features?.email_register_enabled === true;
  /** 密码找回走邮件通道，邮件服务未配置时不显示入口 */
  const emailEnabled = features?.email_register_enabled === true;

  return createPortal(
    <AnimatePresence>
      {isOpen && (
        <motion.div
          className="fixed inset-0 z-[100] flex items-center justify-center p-4"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
        >
          <div
            className="absolute inset-0 bg-[#202124]/40 backdrop-blur-[3px]"
            onClick={onClose}
          />
          <motion.div
            initial={{ opacity: 0, y: 14, scale: 0.985 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 14, scale: 0.985 }}
            transition={{ duration: 0.2, ease: [0.28, 0.11, 0.32, 1] }}
            className="g-account relative max-h-[92vh] w-full max-w-[672px] overflow-y-auto rounded-xl border border-[#dadce0] bg-white px-6 py-7 shadow-[0_24px_80px_rgba(32,33,36,0.22)] sm:px-10 sm:py-10"
            style={{ backgroundColor: "#ffffff" }}
          >
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭登录"
              className="absolute right-4 top-4 grid h-8 w-8 place-items-center rounded-full text-[#5f6368] transition-colors hover:bg-[#f1f3f4] hover:text-[#202124] sm:right-5 sm:top-5"
            >
              <X className="h-4 w-4" />
            </button>

            <div className="flex items-center gap-2.5">
              <span className="grid h-8 w-8 place-items-center rounded-full bg-[#0b57d0] text-[15px] font-semibold text-white">
                M
              </span>
              <span className="text-[14px] font-medium text-[#5f6368]">MindBase</span>
            </div>

            <h2 className="mt-6 text-[24px] font-normal leading-8 tracking-[-0.01em] text-[#202124]">
              {accountView === "register" ? "创建账号" : "登录"}
            </h2>
            <p className="mt-1.5 text-[14px] leading-6 text-[#5f6368]">
              {accountView === "register"
                ? "使用邮箱验证码注册，即刻开始使用"
                : "使用您的 MindBase 账号继续"}
            </p>

            {accountView === "password" && features?.google_enabled && (
              <>
                <button
                  type="button"
                  onClick={() => void startGoogleLogin()}
                  disabled={googleLoading}
                  className="mt-6 flex h-10 w-full items-center justify-center gap-2.5 rounded-md border border-[#dadce0] bg-white text-[13px] font-medium text-[#3c4043] transition-colors hover:bg-[#f8f9fa] disabled:cursor-not-allowed disabled:opacity-60"
                >
                  <GoogleGlyph />
                  <span>{googleLoading ? "正在打开 Google…" : "使用 Google 账号登录"}</span>
                </button>
                {googleError && (
                  <p className="mt-2 text-[12px] leading-5 text-[#d93025]">{googleError}</p>
                )}
                <div className="my-5 flex items-center gap-3">
                  <span className="h-px flex-1 bg-[#e8eaed]" />
                  <span className="text-[11px] text-[#80868b]">或使用邮箱密码</span>
                  <span className="h-px flex-1 bg-[#e8eaed]" />
                </div>
              </>
            )}

            {accountView === "password" ? (
              <form onSubmit={handlePasswordLogin} className="mt-5 flex flex-col gap-4">
                <label className="block text-[12px] font-medium text-[#3c4043]">
                  邮箱
                  <input
                    type="email"
                    className="field mt-1.5 w-full"
                    placeholder="name@example.com"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    required
                    autoFocus
                  />
                </label>
                <label className="block text-[12px] font-medium text-[#3c4043]">
                  密码
                  <input
                    type="password"
                    className="field mt-1.5 w-full"
                    placeholder="输入密码"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    required
                  />
                </label>
                <CaptchaField key={`pwd-${captchaKey}`} onChange={setCaptcha} />
                {error && <p className="text-[12px] leading-5 text-[#d93025]">{error}</p>}
                <button
                  type="submit"
                  disabled={loading}
                  className="mt-1 h-10 w-full rounded-md bg-[#0b57d0] text-[14px] font-medium text-white transition-colors hover:bg-[#0a4cb5] disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {loading ? "登录中…" : "登录"}
                </button>
                <div className="flex flex-col gap-2 text-[12px]">
                  {emailEnabled && (
                    <Link href="/forgot-password" className="text-[#0b57d0] hover:underline">
                      忘记密码？
                    </Link>
                  )}
                  {registerEnabled && (
                    <p className="text-[#5f6368]">
                      没有账号？{" "}
                      <button
                        type="button"
                        onClick={() => {
                          setError("");
                          setAccountView("register");
                        }}
                        className="font-medium text-[#0b57d0] hover:underline"
                      >
                        使用邮箱验证码注册
                      </button>
                    </p>
                  )}
                </div>
              </form>
            ) : (
              <form onSubmit={handleRegister} className="mt-6 flex flex-col gap-4">
                <label className="block text-[12px] font-medium text-[#3c4043]">
                  邮箱
                  <input
                    type="email"
                    className="field mt-1.5 w-full"
                    placeholder="name@example.com"
                    value={regEmail}
                    onChange={(e) => setRegEmail(e.target.value)}
                    required
                    autoFocus
                  />
                </label>
                <label className="block text-[12px] font-medium text-[#3c4043]">
                  密码
                  <input
                    type="password"
                    className="field mt-1.5 w-full"
                    placeholder="8 位以上，含字母和数字"
                    value={regPassword}
                    onChange={(e) => setRegPassword(e.target.value)}
                    required
                  />
                </label>
                <label className="block text-[12px] font-medium text-[#3c4043]">
                  邮箱验证码
                  <div className="mt-1.5 flex gap-2">
                    <input
                      type="text"
                      className="field min-w-0 flex-1"
                      placeholder="6 位验证码"
                      value={regCode}
                      onChange={(e) => setRegCode(e.target.value.replace(/\D/g, ""))}
                      maxLength={6}
                      required
                    />
                    <button
                      type="button"
                      onClick={sendRegisterCode}
                      disabled={regSending || regCooldown > 0 || !regEmail.trim()}
                      className="h-10 shrink-0 rounded-md border border-[#dadce0] px-3 text-[12px] text-[#0b57d0] transition-colors hover:bg-[#f1f3f4] disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {regCooldown > 0 ? `${regCooldown}s` : regSending ? "发送中…" : "发送验证码"}
                    </button>
                  </div>
                </label>
                <CaptchaField key={`reg-${captchaKey}`} onChange={setCaptcha} />
                {error && <p className="text-[12px] leading-5 text-[#d93025]">{error}</p>}
                <button
                  type="submit"
                  disabled={loading}
                  className="mt-1 h-10 w-full rounded-md bg-[#0b57d0] text-[14px] font-medium text-white transition-colors hover:bg-[#0a4cb5] disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {loading ? "注册中…" : "创建账号并登录"}
                </button>
                <p className="text-center text-[12px] text-[#5f6368]">
                  已有账号？{" "}
                  <button
                    type="button"
                    onClick={() => {
                      setError("");
                      setAccountView("password");
                    }}
                    className="font-medium text-[#0b57d0] hover:underline"
                  >
                    返回登录
                  </button>
                </p>
              </form>
            )}
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>,
    document.body,
  );
}

/** Google G mark used by the OAuth entry button. */
function GoogleGlyph() {
  return (
    <svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true">
      <path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.3 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.9 1.2 8.1 3.2l5.7-5.7C34.1 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20c11 0 19.5-8 19.5-20 0-1.3-.1-2.3-.4-3.5z"/>
      <path fill="#FF3D00" d="M6.3 14.7l6.6 4.8C14.7 15.1 18.9 12 24 12c3.1 0 5.9 1.2 8.1 3.2l5.7-5.7C34.1 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z"/>
      <path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.3 35.5 26.8 36 24 36c-5.3 0-9.7-3.3-11.3-8l-6.5 5C9.7 39.7 16.3 44 24 44z"/>
      <path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.3-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34.5 44 24c0-1.3-.1-2.3-.4-3.5z"/>
    </svg>
  );
}
