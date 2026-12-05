/**
 * Auth API - 邮箱密码 / 邮箱验证码 / Google OAuth / token 管理.
 */
import { getAuthHeaders, request } from "./client";
import { computeDeviceFingerprint, isAutomationEnv } from "@/lib/device-attest";

export interface CaptchaResponse {
    captcha_id: string;
    /** data URL ("data:image/png;base64,..."), direct <img src> use */
    image_base64: string;
    /** seconds until the captcha expires */
    expires_in: number;
    /** false → captcha gate degraded (feature off / Redis down), hide the input */
    required: boolean;
}

export interface CaptchaValue {
    captcha_id: string;
    captcha_code: string;
}

/** 设备证明票据（attest 签发，绑定用途 + 指纹） */
export interface DeviceAttestation {
    fp: string;
    ticket: string;
}

/**
 * 设备证明（验证码发送等公开敏感端点的前置闸门）：
 * 拉签名挑战 → 页面计算挑战绑定指纹 → 换 15 分钟票据。
 * 自动化环境（headless 默认特征）直接抛错。
 */
export async function attestDevice(
    purpose: "register_send",
): Promise<DeviceAttestation> {
    if (isAutomationEnv()) {
        throw new Error("检测到自动化环境，无法发送验证码");
    }
    const res = await request<{ challenge: string }>(
        `/auth/attest/challenge?purpose=${encodeURIComponent(purpose)}`,
    );
    const fp = await computeDeviceFingerprint(res.challenge);
    const ticket = await request<{ ticket: string }>("/auth/attest", {
        method: "POST",
        body: JSON.stringify({ challenge: res.challenge, fingerprint: fp }),
    });
    return { fp, ticket: ticket.ticket };
}

export interface AuthFeatures {
    /** email self-registration available (email service configured) */
    email_register_enabled: boolean;
    /** Google OAuth 2.0 login configured */
    google_enabled?: boolean;
}

export interface GoogleOptions {
    enabled: boolean;
    url?: string;
    state?: string;
}

export interface TokenResponse {
    session_token: string;
    token_type: string;
    expires_at?: string;
    user_info: UserInfo;
}

export interface UserInfo {
    uid?: number;
    mid?: number;
    uname?: string;
    nickname?: string | null;
    face?: string;
    avatar?: string | null;
    level?: number;
    roles?: string[];
    session_token?: string;
    /** @deprecated Legacy compat */
    session_id?: string;
}

export const authApi = {
    // 获取图形验证码（登录 / 发送邮箱验证码前的人机校验）
    getCaptcha: () => request<CaptchaResponse>("/auth/captcha"),

    // 登录/注册能力探测（未配置渠道的入口据此隐藏）
    getFeatures: () => request<AuthFeatures>("/auth/features"),

    googleOptions: (purpose: "login" | "bind" = "login") =>
        request<GoogleOptions>(`/auth/google/options?purpose=${purpose}`),

    googleLogin: (code: string, state: string) =>
        request<TokenResponse>("/auth/google/login", {
            method: "POST",
            headers: { "Content-Type": "application/json", ...getAuthHeaders() },
            body: JSON.stringify({ code, state }),
        }),

    // 邮箱 + 密码登录
    login: (
        email: string,
        password: string,
        device?: Record<string, string | undefined>,
        captcha?: CaptchaValue,
    ) =>
        request<TokenResponse>("/auth/login", {
            method: "POST",
            body: JSON.stringify({
                email,
                password,
                device,
                captcha_id: captcha?.captcha_id,
                captcha_code: captcha?.captcha_code,
            }),
        }),

    // 发送邮箱注册验证码（图形验证码 + 设备证明门禁）
    registerSendEmailCode: (email: string, captcha: CaptchaValue, attest?: DeviceAttestation) =>
        request<{ message: string }>("/auth/register/email/send-code", {
            method: "POST",
            headers: attest ? { "X-Fp": attest.fp, "X-Ticket": attest.ticket } : undefined,
            body: JSON.stringify({
                email,
                captcha_id: captcha.captcha_id,
                captcha_code: captcha.captcha_code,
            }),
        }),

    // 邮箱注册（验证码验证所有权）→ 注册即登录
    registerEmail: (data: { email: string; password: string; code: string } & CaptchaValue) =>
        request<TokenResponse>("/auth/register/email", {
            method: "POST",
            body: JSON.stringify(data),
        }),

    // Get current user via Bearer token
    getMe: (token: string) =>
        request<UserInfo>("/auth/me", {
            headers: { Authorization: `Bearer ${token}` },
        }),

    // Logout current device (Bearer token)
    logoutCurrent: (token: string) =>
        request("/auth/token", {
            method: "DELETE",
            headers: { Authorization: `Bearer ${token}` },
        }),

    // Logout all devices
    logoutAll: (token: string) =>
        request("/auth/tokens", {
            method: "DELETE",
            headers: { Authorization: `Bearer ${token}` },
        }),
};
