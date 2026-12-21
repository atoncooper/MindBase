"use client";

import { useEffect, type ReactNode } from "react";
import { usePathname, useRouter } from "next/navigation";
import { useAuth } from "@/lib/auth";

/**
 * Public routes that do NOT require authentication.
 *
 * Everything else is treated as protected (fail-closed): any new route is
 * guarded by default until explicitly added here. The home page "/" is public
 * because it doubles as the login entry.
 */
const PUBLIC_EXACT = ["/"];
const PUBLIC_PREFIXES = [
  "/forgot-password",
  "/reset-password",
  // Google OAuth 回调在弹窗中打开，登录完成前必然未认证。
  "/oauth/google",
  "/oauth/authorize", // MCP OAuth 同意页：未登录时在页内弹出 LoginModal，需保留完整授权 query
  "/notes/shared",
  "/cloud/s",
  "/quiz/shared",
  // 科研项目只读分享页（GET /academic/shared/:token 快照，免登录）
  "/research/shared",
  // Lab prototypes (no user data) — open so they can be demoed before login.
  "/lab",
];

function isPublicPath(pathname: string): boolean {
  if (PUBLIC_EXACT.includes(pathname)) return true;
  return PUBLIC_PREFIXES.some((p) => pathname === p || pathname.startsWith(`${p}/`));
}

/**
 * Global route guard. Renders a minimal Apple-style placeholder while auth
 * state is loading or during the redirect to "/", so protected UI never flashes
 * for unauthenticated users. Public routes pass through untouched.
 */
export function RouteGuard({ children }: { children: ReactNode }) {
  const { status } = useAuth();
  const pathname = usePathname();
  const router = useRouter();
  const isPublic = isPublicPath(pathname ?? "/");

  useEffect(() => {
    if (status === "unauthenticated" && !isPublic) {
      router.replace("/");
    }
  }, [status, isPublic, router]);

  if (!isPublic && status !== "authenticated") {
    return (
      <div className="min-h-screen flex items-center justify-center bg-background">
        <span className="text-sm text-secondary">加载中…</span>
      </div>
    );
  }

  return <>{children}</>;
}
