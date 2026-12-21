import type { Metadata } from "next";
import type { ReactNode } from "react";

export const metadata: Metadata = {
    title: "授权请求 - MindBase",
    description: "确认第三方 MCP 应用请求访问你 MindBase 账号的权限。",
    robots: { index: false, follow: false },
};

export default function OAuthAuthorizeLayout({ children }: { children: ReactNode }) {
    return children;
}
