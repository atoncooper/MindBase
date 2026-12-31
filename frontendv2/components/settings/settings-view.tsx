"use client";

import { useEffect, useState, type ReactNode } from "react";
import Link from "next/link";
import {
    Bell, ChevronRight, CreditCard, FileKey2, Gauge, KeyRound, Mail,
    SlidersHorizontal, Sparkles, Terminal, UserRound,
    type LucideIcon,
} from "lucide-react";
import { useAuth } from "@/lib/auth";
import { payApi, type PayMembership } from "@/lib/api";

type NotificationStatus = NotificationPermission | "unsupported" | "loading";

function SettingsLink({ icon: Icon, title, description, href, detail }: {
    icon: LucideIcon;
    title: string;
    description: string;
    href: string;
    detail?: string;
}) {
    return (
        <Link href={href} className="group flex items-center gap-4 px-5 py-4 transition-colors hover:bg-[#f8f9fb] focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-accent sm:px-6">
            <span className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-[#f2f4f7] text-[#4d5968]">
                <Icon className="h-[18px] w-[18px]" aria-hidden="true" />
            </span>
            <span className="min-w-0 flex-1">
                <span className="block text-[14px] font-medium text-foreground">{title}</span>
                <span className="mt-0.5 block text-[12px] leading-relaxed text-[#696970]">{description}</span>
            </span>
            {detail && <span className="hidden shrink-0 text-[12px] text-[#696970] sm:block">{detail}</span>}
            <ChevronRight className="h-4 w-4 shrink-0 text-[#92929a] group-hover:text-foreground" aria-hidden="true" />
        </Link>
    );
}

function SettingsSection({ title, description, children }: { title: string; description: string; children: ReactNode }) {
    return (
        <section aria-label={title}>
            <div className="mb-3">
                <h2 className="text-[16px] font-semibold text-foreground">{title}</h2>
                <p className="mt-1 text-[12px] leading-relaxed text-[#696970]">{description}</p>
            </div>
            <div className="overflow-hidden rounded-xl border border-[#dedee3] bg-surface divide-y divide-[#eeeeF1]">{children}</div>
        </section>
    );
}

export function SettingsView() {
    const { user } = useAuth();
    const [membership, setMembership] = useState<PayMembership | null>(null);
    const [membershipLoaded, setMembershipLoaded] = useState(false);
    const [notificationStatus, setNotificationStatus] = useState<NotificationStatus>("loading");
    const [notificationBusy, setNotificationBusy] = useState(false);
    const [notificationError, setNotificationError] = useState("");

    useEffect(() => {
        let cancelled = false;
        void payApi.getMembership().then((result) => {
            if (!cancelled) setMembership(result);
        }).catch(() => {
            // The links stay usable when membership information is unavailable.
        }).finally(() => {
            if (!cancelled) setMembershipLoaded(true);
        });
        const syncPermission = () => {
            setNotificationStatus("Notification" in window ? Notification.permission : "unsupported");
        };
        syncPermission();
        window.addEventListener("focus", syncPermission);
        return () => {
            cancelled = true;
            window.removeEventListener("focus", syncPermission);
        };
    }, []);

    async function enableNotifications() {
        if (!("Notification" in window)) return;
        setNotificationBusy(true);
        setNotificationError("");
        try {
            setNotificationStatus(await Notification.requestPermission());
        } catch {
            setNotificationError("无法请求通知权限，请在浏览器的网站设置中检查。");
        } finally {
            setNotificationBusy(false);
        }
    }

    const notificationMessage: Record<NotificationStatus, string> = {
        loading: "正在检查浏览器权限…",
        unsupported: "当前浏览器不支持桌面通知。",
        default: "允许后，后台对话完成和已开启通知的定时任务可发送桌面提醒。",
        granted: "浏览器通知已允许。后台对话完成和已开启通知的定时任务可发送桌面提醒。",
        denied: "浏览器已阻止通知，请在浏览器的网站设置中修改权限。",
    };
    const tier = membership?.active ? (membership.tier ?? "会员").toUpperCase() : "";
    const membershipDetail = membershipLoaded && membership?.active ? `${tier} 会员` : undefined;

    return (
        <div className="mx-auto w-full max-w-[1060px] px-5 py-8 sm:px-8 sm:py-10">
            <header className="border-b border-[#e4e4e8] pb-6">
                <p className="text-[12px] text-[#696970]">个人中心{user ? ` / ${user}` : ""}</p>
                <h1 className="mt-2 text-[26px] font-semibold tracking-tight text-foreground">设置</h1>
                <p className="mt-1.5 max-w-2xl text-[13px] leading-relaxed text-[#696970]">管理账户、安全、通知和服务设置。</p>
            </header>

            <div className="mt-8 grid gap-x-12 gap-y-9 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] lg:items-start">
                <div className="space-y-9">
                    <SettingsSection title="账户与安全" description="更新个人信息，管理登录凭据。">
                        <SettingsLink icon={UserRound} title="个人资料" description="修改头像、昵称、语言和时区。" href="/account#profile" />
                        <SettingsLink icon={Mail} title="邮箱与验证" description="管理登录邮箱及验证状态。" href="/account#email" />
                        <SettingsLink icon={KeyRound} title="密码与安全" description="设置或修改账户密码。" href="/account#password" />
                    </SettingsSection>

                    <SettingsSection title="通知" description="管理此浏览器的提醒权限。">
                        <div className="flex flex-wrap items-center gap-4 px-5 py-4 sm:px-6">
                            <span className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-[#f2f4f7] text-[#4d5968]">
                                <Bell className="h-[18px] w-[18px]" aria-hidden="true" />
                            </span>
                            <div className="min-w-[180px] flex-1">
                                <p className="text-[14px] font-medium text-foreground">浏览器通知</p>
                                <p className="mt-0.5 text-[12px] leading-relaxed text-[#696970]" aria-live="polite">{notificationError || notificationMessage[notificationStatus]}</p>
                            </div>
                            {notificationStatus === "default" && (
                                <button type="button" onClick={() => void enableNotifications()} disabled={notificationBusy} className="rounded-lg border border-[#d2d2d7] px-3 py-2 text-[12px] font-medium text-foreground hover:bg-[#f8f9fb] disabled:opacity-50">
                                    {notificationBusy ? "正在请求…" : "允许通知"}
                                </button>
                            )}
                            {notificationStatus === "granted" && <span className="text-[12px] text-[#377c53]">已允许</span>}
                        </div>
                        {notificationStatus === "granted" && <p className="px-5 pb-4 text-[12px] text-[#696970] sm:px-6">如需关闭，请在浏览器的网站设置中更改通知权限。</p>}
                        <SettingsLink icon={SlidersHorizontal} title="定时任务通知" description="分别设置每个任务的提醒方式。" href="/tasks" />
                    </SettingsSection>
                </div>

                <div className="space-y-9">
                    <SettingsSection title="服务与额度" description="查看可用额度、会员和订单。">
                        <SettingsLink icon={CreditCard} title="会员与订阅" description="查看会员状态和可选套餐。" href="/membership" detail={membershipDetail} />
                        <SettingsLink icon={Gauge} title="用量与额度" description="查看 AI 额度与使用情况。" href="/quota" />
                        <SettingsLink icon={CreditCard} title="订单记录" description="查看支付状态和历史订单。" href="/orders" />
                    </SettingsSection>

                    <SettingsSection title="工具与连接" description="管理工作中使用的工具和访问方式。">
                        <SettingsLink icon={Terminal} title="Coding Plan" description="管理第三方编程套餐及默认模型。" href="/account#coding-plan" />
                        <SettingsLink icon={FileKey2} title="MCP 访问密钥" description="创建和管理个人 MCP 访问密钥。" href="/mcp/keys" />
                        <SettingsLink icon={Sparkles} title="技能商店" description="浏览和管理可用技能。" href="/skills" />
                    </SettingsSection>
                </div>
            </div>
        </div>
    );
}
