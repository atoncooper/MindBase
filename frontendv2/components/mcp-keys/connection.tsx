"use client";

import Link from "next/link";
import { useEffect, useState, useSyncExternalStore } from "react";
import { ArrowUpRight, BookOpen, Check, Copy, KeyRound, Plug, Server } from "lucide-react";
import { API_PREFIX } from "@/lib/api/prefix";

export function McpNavigation({ personal = false }: { personal?: boolean }) {
    return (
        <nav aria-label="MCP 连接方向" className="mb-6 flex gap-5 border-b border-[#dadce0] text-[13px]">
            {[
                { href: "/mcp", label: "连接外部服务", icon: Plug, active: !personal },
                { href: "/mcp/keys", label: "授权第三方访问", icon: KeyRound, active: personal },
            ].map(({ href, label, icon: Icon, active }) => (
                <Link key={href} href={href} aria-current={active ? "page" : undefined}
                    className={"inline-flex items-center gap-2 border-b-2 pb-3 font-medium " +
                        (active ? "border-[#0b57d0] text-[#0b57d0]" : "border-transparent text-[#5f6368] hover:text-[#202124]")}>
                    <Icon size={16} aria-hidden="true" />{label}
                </Link>
            ))}
        </nav>
    );
}

const subscribeOrigin = () => () => {};
const publicPath = (API_PREFIX || "/mindbase/api/v1") + "/mcp";

export function GuideLink({ newTab = false }: { newTab?: boolean }) {
    return (
        <Link href="/mcp/keys/guide" target={newTab ? "_blank" : undefined} rel={newTab ? "noopener noreferrer" : undefined}
            className="inline-flex items-center gap-1.5 rounded text-[13px] font-medium text-[#0b57d0] underline-offset-4 hover:underline">
            <BookOpen size={16} aria-hidden="true" />接入指南
            {newTab && <ArrowUpRight size={14} aria-label="在新标签页打开" />}
        </Link>
    );
}

export function ConnectionDetails({ dialog = false }: { dialog?: boolean }) {
    const endpoint = useSyncExternalStore(subscribeOrigin,
        () => new URL(publicPath, window.location.origin).href, () => "");
    const [feedback, setFeedback] = useState("");

    useEffect(() => {
        if (!feedback) return;
        const timer = window.setTimeout(() => setFeedback(""), 3000);
        return () => window.clearTimeout(timer);
    }, [feedback]);

    async function copyEndpoint() {
        try {
            await navigator.clipboard.writeText(endpoint);
            setFeedback("已复制");
        } catch {
            setFeedback("请手动复制地址");
        }
    }

    return (
        <section aria-label="MCP 服务地址" className="mt-5 rounded-[14px] border border-[#dce2eb] bg-white p-4 sm:p-5">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <h2 className="flex items-center gap-2 text-sm font-semibold text-[#202124]">
                    <Server size={16} className="text-[#536580]" aria-hidden="true" />MCP 服务地址
                </h2>
                {dialog ? <GuideLink newTab /> : <span className="text-xs text-[#64748b]">Streamable HTTP</span>}
            </div>
            <div className="flex items-center gap-2 rounded-[9px] border border-[#e3e8ef] bg-[#f6f8fb] py-2 pl-3 pr-2">
                <code className="min-w-0 flex-1 select-all break-all text-[13px] leading-5 text-[#243b58]">{endpoint}</code>
                <button type="button" disabled={!endpoint} onClick={copyEndpoint} aria-live="polite"
                    className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-[#d8dfe9] bg-white px-2.5 py-2 text-xs font-medium text-[#334967] hover:border-[#95b7ee] hover:text-[#0b57d0]">
                    {feedback === "已复制" ? <Check size={14} /> : <Copy size={14} />}{feedback || "复制地址"}
                </button>
            </div>
            {dialog && <p className="mt-3 text-xs leading-5 text-[#5f6368]">选择 Streamable HTTP，将完整密钥粘贴到 Bearer Token 栏。</p>}
        </section>
    );
}
