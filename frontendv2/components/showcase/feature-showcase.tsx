"use client";

import Link from "next/link";
import { motion } from "framer-motion";
import { ArrowRight } from "lucide-react";
import { ShowcaseSection, type ShowcaseCta } from "./showcase-section";
import { DemoChat } from "./demo-chat";
import { DemoMindmap } from "./demo-mindmap";
import { DemoQuiz } from "./demo-quiz";
import { DemoCloud } from "./demo-cloud";
import { DemoResearch } from "./demo-research";

const EASE_APPLE = [0.28, 0.11, 0.32, 1] as const;

const revealItem = {
  hidden: { opacity: 0, y: 28 },
  show: { opacity: 1, y: 0, transition: { duration: 0.8, ease: EASE_APPLE } },
};

interface FeatureShowcaseProps {
  /** Authed CTAs link to feature pages; anonymous CTAs open the login modal. */
  authed?: boolean;
  onLogin?: () => void;
}

/**
 * The alternating Apple-style showcase bands (copy ⇄ animated demo) plus the
 * closing CTA. Shared by the anonymous landing and the logged-in dashboard
 * homepage; only the CTAs differ.
 */
export function FeatureShowcase({ authed = false, onLogin }: FeatureShowcaseProps) {
  // Anonymous CTAs open the login modal; skip CTA entirely if no handler.
  const cta = (label: string, href: string): ShowcaseCta | undefined => {
    if (authed) return { label, href };
    return onLogin ? { label, onClick: onLogin } : undefined;
  };

  return (
    <div className="w-full">
      <ShowcaseSection
        eyebrow="智能问答"
        title={
          <>
            问你的云盘与笔记，像问一位
            <br className="hidden md:block" />
            读过所有资料的朋友
          </>
        }
        description="MindBase 解析云盘文档与笔记并建立语义索引。直接提问，回答流式生成、思考过程透明，每一条都有出处。"
        bullets={[
          "深度思考与检索步骤可展开查看",
          "回答附引用来源，一键直达云盘文件",
          "自动聚合多份资料，给出综合答案",
        ]}
        visual={<DemoChat />}
        tone="light"
        cta={cta("开始提问", "/chat")}
      />

      <ShowcaseSection
        eyebrow="组织与整理"
        title="笔记与思维导图，让知识自己长成树"
        description="AI 把对话与云盘文档整理成结构化笔记；对话里一句话，结论就能沉淀成导图节点，在画布上继续追问、补全。"
        bullets={[
          "对话 / 云盘文档一键整理成笔记",
          "板聊建议以幽灵节点插入导图，Tab 确认即保存",
          "修订历史、锚点与公开分享链接",
        ]}
        visual={<DemoMindmap />}
        flip
        tone="gray"
        cta={cta("去整理笔记", "/notes")}
      />

      <ShowcaseSection
        eyebrow="练习与回顾"
        title="AI 出题检验，错题强化，形成记忆闭环"
        description="上传错题图片、考试大纲或任何主题，AI 自动出题并批改；错题本针对薄弱点由易到难生成变式新题。"
        bullets={[
          "错题图片 / 大纲自动识别并出题",
          "逐题批改，成绩与错题都留档",
          "错题强化：按薄弱点生成变式题",
        ]}
        visual={<DemoQuiz />}
        tone="light"
        cta={cta("去练习", "/quiz")}
      />

      <ShowcaseSection
        eyebrow="云端文档"
        title="文档与笔记，收进同一个知识库"
        description="上传到云盘的 PDF / Word / Markdown 自动解析入库，笔记与云盘文件在同一处语义检索与对话。"
        bullets={[
          "PDF / Word / Markdown 自动解析入库",
          "笔记与云盘文件统一检索",
          "文件分享、回收站与配额管理",
        ]}
        visual={<DemoCloud />}
        flip
        tone="gray"
        cta={cta("打开云盘", "/cloud-drive")}
      />

      <ShowcaseSection
        eyebrow="科研工作台"
        title="从读文献到写论文，一条研究流水线"
        description="科研项目把文献检索、证据核验、实验分析与写作文档串成一条流水线，AI 助手全程参与。"
        bullets={[
          "文献检索与证据核验分阶段推进",
          "实验、写作与审批进度一目了然",
          "项目文件与云盘目录打通",
        ]}
        visual={<DemoResearch />}
        tone="light"
        cta={cta("进入科研", "/research")}
      />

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
            把<span className="text-gradient-ink">「资料」</span>
            变成知识，从今天开始
          </motion.h2>
          <motion.p variants={revealItem} className="mt-4 max-w-[440px] text-[15px] leading-relaxed text-secondary md:text-[17px]">
            接入云盘与笔记，之后每一次提问、每一份笔记、每一场测验，都在为你的知识库添砖加瓦。
          </motion.p>
          <motion.div variants={revealItem} className="mt-8">
            {authed ? (
              <Link href="/chat" className="btn-pill btn-primary inline-flex h-11 items-center gap-1.5 px-7 text-[15px]">
                进入对话
                <ArrowRight className="h-4 w-4" aria-hidden="true" />
              </Link>
            ) : (
              onLogin && (
                <button onClick={onLogin} className="btn-pill btn-primary h-11 px-7 text-[15px]">
                  登录开始使用
                </button>
              )
            )}
          </motion.div>
        </motion.div>
      </div>
    </div>
  );
}
