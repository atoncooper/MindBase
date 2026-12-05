"use client";

import { motion, useReducedMotion } from "framer-motion";
import { Check, FileText, FlaskConical, Loader2, PenLine, ShieldCheck } from "lucide-react";

const EASE_APPLE = [0.28, 0.11, 0.32, 1] as const;

const STAGES = [
  { icon: FileText, label: "文献检索", desc: "抓到 18 篇相关论文" },
  { icon: ShieldCheck, label: "证据核验", desc: "3 条结论已交叉核对" },
  { icon: FlaskConical, label: "实验分析", desc: "对照结果显著" },
  { icon: PenLine, label: "写作文档", desc: "草稿已同步到云盘" },
] as const;

/**
 * Mockup of the research workbench: project stages advance in order and the
 * project card settles into a finished state. Static under reduced motion.
 */
export function DemoResearch() {
  const reduced = useReducedMotion();

  return (
    <div className="rounded-2xl border border-border bg-surface p-4 shadow-[0_20px_60px_rgba(0,0,0,0.08)] transition-shadow hover:shadow-[0_24px_70px_rgba(0,0,0,0.11)] md:p-5">
      <div className="flex items-center gap-1.5 border-b border-border-subtle pb-3">
        <FlaskConical className="h-3.5 w-3.5 text-accent" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-foreground">
          科研项目 · 多模态检索综述
        </span>
        <span className="rounded-full bg-accent-soft px-2 py-0.5 text-[10px] text-accent">
          {reduced ? "进行中" : "AI 协作中"}
        </span>
      </div>

      <div className="flex flex-col gap-2.5 pt-4">
        {STAGES.map((s, i) => {
          const Icon = s.icon;
          const done = reduced || i < STAGES.length - 1;
          return (
            <motion.div
              key={s.label}
              initial={reduced ? false : { opacity: 0, x: -10 }}
              animate={{ opacity: 1, x: 0 }}
              transition={{ duration: 0.45, delay: reduced ? 0 : 0.15 + i * 0.35, ease: EASE_APPLE }}
              className="flex items-center gap-3 rounded-xl border border-border-subtle bg-background px-3 py-2.5"
            >
              <span
                className={`grid h-7 w-7 shrink-0 place-items-center rounded-lg ${
                  done ? "bg-success/10 text-success" : "bg-accent-soft text-accent"
                }`}
              >
                {done ? <Check className="h-3.5 w-3.5" aria-hidden="true" /> : <Icon className="h-3.5 w-3.5" aria-hidden="true" />}
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-[13px] font-medium text-foreground">{s.label}</span>
                <span className="block text-[11px] text-tertiary">{s.desc}</span>
              </span>
              {!done && <Loader2 className="h-3.5 w-3.5 animate-spin text-accent" aria-hidden="true" />}
            </motion.div>
          );
        })}
      </div>

      <div className="mt-4 border-t border-border-subtle pt-3 text-[11px] text-secondary">
        项目文件与云盘目录打通，写作草稿自动回存
      </div>
    </div>
  );
}
