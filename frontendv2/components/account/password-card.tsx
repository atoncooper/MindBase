"use client";

import { useEffect, useState } from "react";
import { Check, Eye, EyeOff, KeyRound, Pencil } from "lucide-react";
import { userApi, type CaptchaValue, type ProfileData, type SecurityOverview } from "@/lib/api";
import { CaptchaField } from "@/components/captcha-field";
import {
    FormCard,
    EditButton,
    CancelButton,
    PrimaryButton,
    Tag,
} from "./form-card";

interface Props {
    profile: ProfileData;
    security: SecurityOverview;
    onReload: () => void;
    onToast: (msg: string, type: "success" | "error") => void;
}

export function PasswordCard({ profile, security, onReload, onToast }: Props) {
    const [editing, setEditing] = useState(false);
    const [oldPw, setOldPw] = useState("");
    const [newPw, setNewPw] = useState("");
    const [confirmPw, setConfirmPw] = useState("");
    const [code, setCode] = useState("");
    const [show, setShow] = useState(false);
    const [sending, setSending] = useState(false);
    const [cooldown, setCooldown] = useState(0);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState<string | null>(null);

    // Captcha for the 2FA send-code request. Bumping captchaKey remounts
    // CaptchaField with a fresh image (each send consumes the captcha).
    const [captcha, setCaptcha] = useState<CaptchaValue>({ captcha_id: "", captcha_code: "" });
    const [captchaKey, setCaptchaKey] = useState(0);

    // 二次验证（与后端对齐）：
    //   修改密码 —— 有已验证邮箱时要求邮箱验证码；
    //   首次设置 —— 没有旧密码这一知识因子，同样强制邮箱验证码；未验证则先绑定。
    const hasVerifiedEmail = !!profile.email_verified && !!profile.email;
    const needsCode = hasVerifiedEmail;
    const noVerifiedContact = !security.has_password && !hasVerifiedEmail;

    useEffect(() => {
        if (cooldown <= 0) return;
        const t = setInterval(() => setCooldown((v) => Math.max(0, v - 1)), 1000);
        return () => clearInterval(t);
    }, [cooldown]);

    function reset() {
        setOldPw("");
        setNewPw("");
        setConfirmPw("");
        setCode("");
        setCooldown(0);
        setError(null);
        setShow(false);
        setEditing(false);
    }

    function enterEdit() {
        setOldPw("");
        setNewPw("");
        setConfirmPw("");
        setCode("");
        setCooldown(0);
        setError(null);
        setEditing(true);
    }

    async function sendCode() {
        if (cooldown > 0 || !profile.email) return;
        setSending(true);
        try {
            await userApi.sendEmailCode({
                email: profile.email,
                purpose: "twofa",
                captcha_id: captcha.captcha_id,
                captcha_code: captcha.captcha_code,
            });
            onToast("验证码已发送至邮箱", "success");
            setCooldown(60);
        } catch (e) {
            onToast(e instanceof Error ? e.message : "发送失败", "error");
        } finally {
            setSending(false);
            // The captcha was consumed regardless of outcome.
            setCaptchaKey((k) => k + 1);
        }
    }

    async function save() {
        setError(null);
        if (newPw.length < 8) {
            setError("新密码至少 8 位");
            return;
        }
        if (newPw.length > 72) {
            setError("新密码不能超过 72 个字符");
            return;
        }
        if (newPw !== confirmPw) {
            setError("两次输入的新密码不一致");
            return;
        }
        if (security.has_password) {
            if (!oldPw) {
                setError("请填写当前密码");
                return;
            }
        } else if (!newPw) {
            setError("请输入新密码");
            return;
        }
        if (noVerifiedContact) {
            setError("请先绑定并验证邮箱，再设置密码");
            return;
        }
        if (needsCode && !code.trim()) {
            setError("请输入邮箱验证码");
            return;
        }
        setSaving(true);
        try {
            if (security.has_password) {
                const res = await userApi.changePassword({
                    old_password: oldPw,
                    new_password: newPw,
                    email_code: needsCode ? code.trim() : undefined,
                });
                reset();
                onReload();
                if (res.other_sessions_revoked === false) {
                    onToast("密码已修改，但其他设备退出失败，请手动退出所有设备", "error");
                } else {
                    onToast("密码已修改，其他设备已退出登录", "success");
                }
                return;
            } else {
                await userApi.setPassword({
                    password: newPw,
                    email_code: needsCode ? code.trim() : undefined,
                });
            }
            reset();
            onToast("密码已设置", "success");
            onReload();
        } catch (e) {
            setError(e instanceof Error ? e.message : "操作失败");
        } finally {
            setSaving(false);
        }
    }

    return (
        <FormCard
            title="密码"
            description="用于账号登录。修改需验证当前密码，并通过已验证邮箱完成二次验证。"
            action={
                editing ? undefined : (
                    <EditButton
                        icon={<Pencil className="h-3 w-3" />}
                        label={security.has_password ? "修改" : "设置"}
                        onClick={enterEdit}
                    />
                )
            }
            footer={
                editing ? (
                    <>
                        <button
                            type="button"
                            onClick={() => setShow((p) => !p)}
                            className="mr-auto inline-flex h-8 items-center gap-1 rounded-md px-2 text-[12px] text-secondary hover:bg-border-subtle"
                        >
                            {show ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                            {show ? "隐藏" : "显示"}
                        </button>
                        <CancelButton onClick={reset} disabled={saving}>
                            取消
                        </CancelButton>
                        <PrimaryButton
                            icon={<Check className="mr-1.5 h-3.5 w-3.5" />}
                            loading={saving}
                            onClick={save}
                        >
                            保存
                        </PrimaryButton>
                    </>
                ) : undefined
            }
        >
            {editing ? (
                <div className="flex flex-col gap-3 px-5 py-4">
                    {security.has_password && (
                        <input
                            className="field"
                            type={show ? "text" : "password"}
                            value={oldPw}
                            onChange={(e) => {
                                setOldPw(e.target.value);
                                setError(null);
                            }}
                            placeholder="当前密码"
                            autoComplete="current-password"
                        />
                    )}
                    <input
                        className="field"
                        type={show ? "text" : "password"}
                        value={newPw}
                        onChange={(e) => {
                            setNewPw(e.target.value);
                            setError(null);
                        }}
                        placeholder="新密码（8–72 位，含字母和数字）"
                        autoComplete="new-password"
                    />
                    <input
                        className="field"
                        type={show ? "text" : "password"}
                        value={confirmPw}
                        onChange={(e) => {
                            setConfirmPw(e.target.value);
                            setError(null);
                        }}
                        placeholder="再次输入新密码"
                        autoComplete="new-password"
                    />
                    {needsCode && (
                        <>
                            <div className="flex gap-2">
                                <input
                                    className="field"
                                    value={code}
                                    onChange={(e) => {
                                        setCode(e.target.value);
                                        setError(null);
                                    }}
                                    placeholder="邮箱验证码（二次验证）"
                                    autoComplete="one-time-code"
                                    inputMode="numeric"
                                />
                                <button
                                    type="button"
                                    onClick={sendCode}
                                    disabled={sending || cooldown > 0}
                                    className="inline-flex h-10 shrink-0 items-center rounded-[var(--radius)] border border-border px-3 text-[12px] font-medium text-accent transition-colors hover:bg-[#f8f9fa] disabled:opacity-40"
                                >
                                    {cooldown > 0 ? `${cooldown}s` : sending ? "发送中…" : "发送验证码"}
                                </button>
                            </div>
                            <CaptchaField key={captchaKey} onChange={setCaptcha} />
                            <p className="text-[12px] text-tertiary">
                                验证码将发送至 {profile.email}
                            </p>
                        </>
                    )}
                    {noVerifiedContact && (
                        <p className="rounded-md border border-border bg-border-subtle px-3 py-2 text-[12px] text-secondary">
                            账号尚未绑定已验证邮箱，无法设置密码——请先在上方绑定并验证邮箱。
                        </p>
                    )}
                    {error && (
                        <div className="rounded-md border border-danger/20 bg-danger/5 px-3 py-2 text-[12px] text-danger">
                            {error}
                        </div>
                    )}
                </div>
            ) : (
                <div className="flex items-center gap-3 px-5 py-3.5">
                    <KeyRound className="h-4 w-4 shrink-0 text-secondary" />
                    <div className="min-w-0 flex-1 text-[13px] text-foreground">
                        {security.has_password ? (
                            <span className="select-none tracking-widest">••••••••</span>
                        ) : (
                            <span className="text-tertiary">未设置</span>
                        )}
                    </div>
                    <Tag tone={security.has_password ? "ok" : "warn"}>
                        {security.has_password ? "已设置" : "未设置"}
                    </Tag>
                </div>
            )}
        </FormCard>
    );
}
