import {
  MessageCircle,
  NotebookPen,
  Network,
  Cloud,
  BookOpen,
  Crown,
  Settings,
  UserCircle,
  FlaskConical,
  Sparkles,
  type LucideIcon,
} from "lucide-react";

export type NavPlacement = "primary" | "more" | "account";

export interface NavItem {
  id: string;
  label: string;
  href: string;
  icon: LucideIcon;
  placement: NavPlacement;
}

/**
 * Top navigation configuration - all app features live in the top nav bar.
 *
 * - primary: shown as direct links in the bar
 * - more: collapsed under a "更多" dropdown (low-frequency modules)
 * - account: right-side account area (settings / profile)
 */
export const navItems: NavItem[] = [
  { id: "chat", label: "对话", href: "/chat", icon: MessageCircle, placement: "primary" },
  { id: "notes", label: "笔记", href: "/notes", icon: NotebookPen, placement: "primary" },
  { id: "mindmap", label: "思维导图", href: "/mindmap", icon: Network, placement: "primary" },
  { id: "cloud-drive", label: "云盘", href: "/cloud-drive", icon: Cloud, placement: "primary" },
  { id: "quiz", label: "题目练习", href: "/quiz", icon: BookOpen, placement: "primary" },
  // Research workspace is a top-level entry (daily workflow for the academic agent).
  { id: "research", label: "科研", href: "/research", icon: FlaskConical, placement: "primary" },
  // Low-frequency modules collapsed under "更多"
  { id: "skills", label: "技能商店", href: "/skills", icon: Sparkles, placement: "more" },
  { id: "membership", label: "会员中心", href: "/membership", icon: Crown, placement: "more" },
  // Right-side account area
  { id: "settings", label: "设置", href: "/settings", icon: Settings, placement: "account" },
  { id: "account", label: "个人中心", href: "/account", icon: UserCircle, placement: "account" },
];

export const primaryNavItems = navItems.filter((i) => i.placement === "primary");
export const moreNavItems = navItems.filter((i) => i.placement === "more");
export const accountNavItems = navItems.filter((i) => i.placement === "account");
