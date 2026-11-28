"use client";

import { Fragment, useEffect, useState, type ReactNode } from "react";
import Link from "next/link";
import { motion } from "framer-motion";
import { ArrowRight } from "lucide-react";
import { ShowcaseSection, type ShowcaseCta } from "./showcase-section";
import { DemoChat } from "./demo-chat";
import { DemoPipeline } from "./demo-pipeline";
import { DemoMindmap } from "./demo-mindmap";
import { DemoQuiz } from "./demo-quiz";
import { DemoCloud } from "./demo-cloud";
import { DemoGraph } from "./demo-graph";
import {
  showcaseApi,
  type PublicShowcaseItem,
  type ShowcaseTone,
  type ShowcaseVisualKey,
} from "@/lib/api/showcase";

const EASE_APPLE = [0.28, 0.11, 0.32, 1] as const;

const revealItem = {
  hidden: { opacity: 0, y: 28 },
  show: { opacity: 1, y: 0, transition: { duration: 0.8, ease: EASE_APPLE } },
};

/** One showcase band as consumed by this component (DB API item or built-in fallback). */
interface ShowcaseEntry {
  key: string;
  eyebrow: string;
  title: string;
  description: string;
  bullets: string[];
  visualKey: ShowcaseVisualKey;
  ctaLabel: string;
  ctaHref: string;
  tone: ShowcaseTone;
  flip: boolean;
}

/**
 * Built-in fallback copy: the original six hand-written bands. Always rendered
 * immediately (no loading state / layout jank); replaced only when the public
 * DB API returns a non-empty list.
 */
const DEFAULT_SHOWCASE: ShowcaseEntry[] = [
  {
    key: "chat",
    eyebrow: "智能问答",
    title: "问你的收藏夹，像问一位\n看过所有视频的朋友",
    description:
      "MindBase 把视频转写成文本并建立语义索引。直接提问，回答流式生成、思考过程透明，每一条都有出处。",
    bullets: [
      "深度思考与检索步骤可展开查看",
      "回答附引用来源，一键跳转原视频时间点",
      "自动聚合多个视频，给出综合答案",
    ],
    visualKey: "chat",
    ctaLabel: "开始提问",
    ctaHref: "/chat",
    tone: "light",
    flip: false,
  },
  {
    key: "pipeline",
    eyebrow: "知识库构建",
    title: "一键把整个收藏夹，变成可检索的知识库",
    description:
      "同步 B站收藏夹后自动下载音频、语音转写、语义分块并向量化入库。收藏不再吃灰，变成随取随用的第二大脑。",
    bullets: [
      "接入 B站收藏夹，防误删的可靠同步",
      "语音转写全文入库，官方字幕优先",
      "语义分块 + 向量索引，按含义而非关键词检索",
    ],
    visualKey: "pipeline",
    ctaLabel: "去同步收藏夹",
    ctaHref: "/favorites",
    tone: "gray",
    flip: true,
  },
  {
    key: "mindmap",
    eyebrow: "整理与组织",
    title: "笔记与思维导图，让知识自己长成树",
    description:
      "AI 把视频要点整理成结构化笔记；对话里一句话，结论就能沉淀成导图节点，在画布上继续追问、补全。",
    bullets: [
      "对话 / 云盘文档一键整理成笔记",
      "板聊建议以幽灵节点插入导图，Tab 确认即保存",
      "修订历史、锚点与公开分享链接",
    ],
    visualKey: "mindmap",
    ctaLabel: "去整理笔记",
    ctaHref: "/notes",
    tone: "light",
    flip: false,
  },
  {
    key: "quiz",
    eyebrow: "练习与回顾",
    title: "AI 出题检验，定时提醒，形成记忆闭环",
    description:
      "根据知识库内容自动出题、自动批改；设定定时任务到点推送，答题结果反哺你的知识盲区地图。",
    bullets: [
      "按已学内容智能出题，逐题批改",
      "定时出题：到点自动执行并提醒",
      "知识盲区追踪，弱项看得见",
    ],
    visualKey: "quiz",
    ctaLabel: "去练习",
    ctaHref: "/quiz",
    tone: "gray",
    flip: true,
  },
  {
    key: "cloud",
    eyebrow: "云端文档",
    title: "文档和视频，收进同一个知识库",
    description:
      "上传到云盘的 PDF / Word / Markdown 自动解析入库，音频文件自动转写。所有知识与 B站收藏在同一处语义检索。",
    bullets: [
      "PDF / Word / Markdown 自动解析入库",
      "音频文件自动语音转写",
      "与收藏视频共用同一套语义检索",
    ],
    visualKey: "cloud",
    ctaLabel: "打开云盘",
    ctaHref: "/cloud-drive",
    tone: "light",
    flip: false,
  },
  {
    key: "graph",
    eyebrow: "知识图谱",
    title: "知识连成网络，盲区一眼看穿",
    description:
      "已学的知识点自动关联成图；哪些概念掌握扎实、哪些还是空白，图谱和盲区地图直接告诉你，学习路线不再靠感觉。",
    bullets: [
      "知识点自动关联，可视化浏览",
      "结合测验结果标记知识盲区",
      "按图索骥，规划下一步学什么",
    ],
    visualKey: "graph",
    ctaLabel: "查看知识图谱",
    ctaHref: "/graph",
    tone: "gray",
    flip: true,
  },
];

const VISUAL_KEYS: readonly ShowcaseVisualKey[] = [
  "chat",
  "pipeline",
  "mindmap",
  "quiz",
  "cloud",
  "graph",
];

function isVisualKey(value: unknown): value is ShowcaseVisualKey {
  return typeof value === "string" && (VISUAL_KEYS as readonly string[]).includes(value);
}

/** Map a public API item to the component shape; invalid items return null. */
function normalizeItem(item: PublicShowcaseItem): ShowcaseEntry | null {
  if (!item || typeof item.title !== "string" || typeof item.description !== "string") return null;
  if (!item.title.trim() || !item.description.trim()) return null;
  return {
    key: typeof item.key === "string" ? item.key : "",
    eyebrow: typeof item.eyebrow === "string" ? item.eyebrow : "",
    title: item.title,
    description: item.description,
    bullets: Array.isArray(item.bullets)
      ? item.bullets.filter((bullet): bullet is string => typeof bullet === "string" && bullet.length > 0)
      : [],
    visualKey: isVisualKey(item.visualKey) ? item.visualKey : "chat",
    ctaLabel: typeof item.ctaLabel === "string" ? item.ctaLabel : "",
    ctaHref: typeof item.ctaHref === "string" ? item.ctaHref : "",
    tone: item.tone === "gray" ? "gray" : "light",
    flip: Boolean(item.flip),
  };
}

/** Render a title where "\n" becomes a line break (admin controls the copy). */
function renderTitle(title: string): ReactNode {
  const lines = title.split("\n");
  if (lines.length <= 1) return title;
  return lines.map((line, index) => (
    <Fragment key={index}>
      {index > 0 ? <br /> : null}
      {line}
    </Fragment>
  ));
}

function visualFor(visualKey: ShowcaseVisualKey): ReactNode {
  switch (visualKey) {
    case "pipeline":
      return <DemoPipeline />;
    case "mindmap":
      return <DemoMindmap />;
    case "quiz":
      return <DemoQuiz />;
    case "cloud":
      return <DemoCloud />;
    case "graph":
      return <DemoGraph />;
    case "chat":
    default:
      return <DemoChat />;
  }
}

interface FeatureShowcaseProps {
  /** Authed CTAs link to feature pages; anonymous CTAs open the login modal. */
  authed?: boolean;
  onShowQRLogin?: () => void;
}

/**
 * The alternating Apple-style showcase bands (copy ⇄ animated demo) plus the
 * closing CTA. Shared by the anonymous landing and the logged-in dashboard
 * homepage; only the CTAs differ.
 *
 * Bands come from the public DB-driven showcase API; the built-in six bands
 * render immediately and remain the fallback when the API fails or is empty.
 */
export function FeatureShowcase({ authed = false, onShowQRLogin }: FeatureShowcaseProps) {
  const [entries, setEntries] = useState<ShowcaseEntry[]>(DEFAULT_SHOWCASE);

  useEffect(() => {
    let cancelled = false;
    showcaseApi
      .publicList()
      .then((res) => {
        if (cancelled) return;
        const normalized = (res.items ?? [])
          .map(normalizeItem)
          .filter((item): item is ShowcaseEntry => item !== null);
        // Never wipe the built-in copy with an empty/partial payload.
        if (normalized.length > 0) setEntries(normalized);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  // Anonymous CTAs open the login modal; skip CTA entirely if no handler.
  const ctaFor = (entry: ShowcaseEntry): ShowcaseCta | undefined => {
    if (!entry.ctaLabel) return undefined;
    if (authed) return entry.ctaHref ? { label: entry.ctaLabel, href: entry.ctaHref } : undefined;
    return onShowQRLogin ? { label: entry.ctaLabel, onClick: onShowQRLogin } : undefined;
  };

  return (
    <div className="w-full">
      {entries.map((entry, index) => (
        <ShowcaseSection
          key={`${entry.key || "showcase"}-${index}`}
          eyebrow={entry.eyebrow}
          title={renderTitle(entry.title)}
          description={entry.description}
          bullets={entry.bullets}
          visual={visualFor(entry.visualKey)}
          tone={entry.tone}
          flip={entry.flip}
          cta={ctaFor(entry)}
        />
      ))}

      {/* Closing CTA band */}
      <div className="bg-surface">
        <motion.div
          variants={{ hidden: {}, show: { transition: { staggerChildren: 0.09 } } }}
          initial="hidden"
          whileInView="show"
          viewport={{ once: true, margin: "-80px" }}
          className="mx-auto flex w-full max-w-[720px] flex-col items-center px-6 py-24 text-center md:py-32"
        >
          <motion.h2
            variants={revealItem}
            className="display-hero text-[30px] text-foreground md:text-[44px]"
          >
            把<span className="text-gradient-ink">「收藏」</span>
            变成知识，从今天开始
          </motion.h2>
          <motion.p variants={revealItem} className="mt-4 max-w-[440px] text-[15px] leading-relaxed text-secondary md:text-[17px]">
            同步一个收藏夹只要几分钟，之后每一次提问、每一份笔记、每一场测验，都在为你的知识库添砖加瓦。
          </motion.p>
          <motion.div variants={revealItem} className="mt-8">
            {authed ? (
              <Link href="/chat" className="btn-pill btn-primary inline-flex h-11 items-center gap-1.5 px-7 text-[15px]">
                进入对话
                <ArrowRight className="h-4 w-4" aria-hidden="true" />
              </Link>
            ) : (
              onShowQRLogin && (
                <button onClick={onShowQRLogin} className="btn-pill btn-primary h-11 px-7 text-[15px]">
                  扫码登录开始构建
                </button>
              )
            )}
          </motion.div>
        </motion.div>
      </div>
    </div>
  );
}
