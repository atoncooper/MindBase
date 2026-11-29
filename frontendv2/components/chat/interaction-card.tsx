"use client";

/**
 * InteractionCard - AI→用户结构化交互卡（ask_user 工具 → `interact` SSE 帧）。
 *
 * 三种形态（与 app-ts InteractionPayload 对齐）：
 *   clarify —— 澄清提问，可点选项，选择后自动作为下一条消息发送；
 *   confirm —— 写操作前确认，选项即「确认执行 / 取消」；
 *   form    —— 多字段表单一次收集，提交时把「字段label：值」逐行拼成答案。
 *
 * 回答即发送（round-based，无恢复协议）：answered 后进入只读 settled 态。
 */

import { useState, type ComponentType } from "react";
import { Check, CheckCircle2, ChevronRight, CircleHelp, ClipboardList, Send, ShieldCheck } from "lucide-react";
import { cn } from "@/lib/utils";
import type { ChatInteraction } from "@/lib/chat-stream";

const KIND_META: Record<
    ChatInteraction["kind"],
    { label: string; hint: string; icon: ComponentType<{ className?: string }> }
> = {
    clarify: { label: "请你选择", hint: "选择一个选项后自动继续", icon: CircleHelp },
    confirm: { label: "请确认操作", hint: "确认后才会执行该操作", icon: ShieldCheck },
    form: { label: "补充信息", hint: "填写以下信息以继续对话", icon: ClipboardList },
};

const FIELD_TYPE: Record<string, string> = {
    text: "text",
    email: "email",
    datetime: "datetime-local",
    select: "select",
};

export function InteractionCard({
    interaction,
    answered,
    disabled,
    onAnswer,
}: {
    interaction: ChatInteraction;
    answered: boolean;
    disabled?: boolean;
    onAnswer: (answer: string) => void;
}) {
    const [values, setValues] = useState<Record<string, string>>({});
    const [selected, setSelected] = useState<string | null>(null);
    const [formError, setFormError] = useState<string | null>(null);

    const isForm = interaction.kind === "form";
    const chips = isForm ? [] : interaction.options ?? [];
    const fields = isForm ? interaction.fields ?? [] : [];
    const locked = answered || disabled;
    const meta = KIND_META[interaction.kind];
    const Icon = meta.icon;

    const choose = (value: string) => {
        if (locked) return;
        setSelected(value);
        onAnswer(value);
    };

    const submitForm = () => {
        const missing = fields.filter((f) => f.required && !values[f.name]?.trim());
        if (missing.length > 0) {
            setFormError(`请填写：${missing.map((f) => f.label).join("、")}`);
            return;
        }
        const lines = fields
            .filter((f) => values[f.name]?.trim())
            .map((f) => `${f.label}：${values[f.name]!.trim()}`);
        if (lines.length === 0) {
            setFormError("请至少填写一项");
            return;
        }
        setFormError(null);
        onAnswer(lines.join("\n"));
    };

    return (
        <div
            className={cn(
                "mt-3 w-full max-w-3xl overflow-hidden rounded-2xl border border-border bg-surface shadow-[0_8px_28px_rgba(15,23,42,0.06)] transition-opacity",
                locked && "opacity-80",
            )}
            role="group"
            aria-label={meta.label}
        >
            <div className="flex items-center gap-3 border-b border-border-subtle bg-[#f8f9fb] px-4 py-3">
                <span className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-accent-soft text-accent">
                    <Icon className="h-4 w-4" />
                </span>
                <div className="min-w-0 flex-1">
                    <div className="text-[13px] font-semibold leading-5 text-foreground">{meta.label}</div>
                    <div className="mt-0.5 text-[11px] leading-4 text-tertiary">{meta.hint}</div>
                </div>
                {answered ? (
                    <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-success/10 px-2.5 py-1 text-[10px] font-medium text-success">
                        <CheckCircle2 className="h-3 w-3" />
                        已提交
                    </span>
                ) : (
                    <span className="shrink-0 rounded-full bg-surface px-2.5 py-1 text-[10px] font-medium text-secondary ring-1 ring-border-subtle">
                        {isForm ? "待填写" : "请选择"}
                    </span>
                )}
            </div>

            <div className="px-4 pb-4 pt-3.5">
                <p className="text-[14.5px] font-medium leading-6 text-foreground">
                    {interaction.question}
                </p>
                {interaction.context && (
                    <div className="mt-2 rounded-lg border border-[#eef0f3] bg-[#f7f8fa] px-3 py-2 text-[12px] leading-5 text-secondary">
                        {interaction.context}
                    </div>
                )}

                {chips.length > 0 && (
                    <div className="mt-3 grid gap-2">
                        {chips.map((option, index) => {
                            const active = selected === option.value;
                            return (
                                <button
                                    key={option.value}
                                    type="button"
                                    disabled={locked}
                                    aria-pressed={active}
                                    onClick={() => choose(option.value)}
                                    className={cn(
                                        "group flex w-full items-center gap-2.5 rounded-xl border px-3.5 py-2.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40",
                                        active
                                            ? "border-accent bg-accent-soft"
                                            : "border-border-subtle bg-background/40 hover:border-accent/50 hover:bg-accent-soft/40",
                                        locked ? "cursor-default" : "cursor-pointer",
                                    )}
                                >
                                    <span
                                        className={cn(
                                            "grid h-5 w-5 shrink-0 place-items-center rounded-full border text-[10px] font-semibold",
                                            active
                                                ? "border-accent bg-accent text-white"
                                                : "border-border text-tertiary group-hover:border-accent/60 group-hover:text-accent",
                                        )}
                                    >
                                        {active ? <Check className="h-3 w-3" /> : index + 1}
                                    </span>
                                    <span className="min-w-0 flex-1 text-[13px] font-medium text-foreground">
                                        {option.label}
                                    </span>
                                    {!locked && (
                                        <ChevronRight className="h-3.5 w-3.5 shrink-0 text-tertiary opacity-0 transition-opacity group-hover:opacity-100" />
                                    )}
                                </button>
                            );
                        })}
                    </div>
                )}

                {fields.length > 0 && (
                    <div className="mt-3 space-y-3">
                        {fields.map((field) => (
                            <label key={field.name} className="block">
                                <span className="mb-1.5 flex items-center gap-1.5 text-[12px] font-semibold text-foreground">
                                    {field.label}
                                    {field.required ? (
                                        <span className="text-danger" aria-hidden="true">*</span>
                                    ) : (
                                        <span className="text-[10px] font-normal text-tertiary">可选</span>
                                    )}
                                </span>
                                {FIELD_TYPE[field.type ?? "text"] === "select" ? (
                                    <select
                                        value={values[field.name] ?? ""}
                                        disabled={locked}
                                        onChange={(e) =>
                                            setValues((prev) => ({ ...prev, [field.name]: e.target.value }))
                                        }
                                        className="h-10 w-full rounded-xl border border-border bg-[#fbfbfc] px-3 text-[13px] text-foreground outline-none transition-colors placeholder:text-tertiary focus:border-accent focus:bg-surface focus:ring-2 focus:ring-accent/15 disabled:opacity-70"
                                    >
                                        <option value="">请选择…</option>
                                        {(field.options ?? []).map((option) => (
                                            <option key={option.value} value={option.value}>
                                                {option.label}
                                            </option>
                                        ))}
                                    </select>
                                ) : (
                                    <input
                                        type={FIELD_TYPE[field.type ?? "text"]}
                                        value={values[field.name] ?? ""}
                                        disabled={locked}
                                        onChange={(e) =>
                                            setValues((prev) => ({ ...prev, [field.name]: e.target.value }))
                                        }
                                        className="h-10 w-full rounded-xl border border-border bg-[#fbfbfc] px-3 text-[13px] text-foreground outline-none transition-colors placeholder:text-tertiary focus:border-accent focus:bg-surface focus:ring-2 focus:ring-accent/15 disabled:opacity-70"
                                    />
                                )}
                            </label>
                        ))}
                        {formError && (
                            <p role="alert" className="rounded-lg bg-danger/5 px-3 py-2 text-[11px] leading-5 text-danger">
                                {formError}
                            </p>
                        )}
                        {!answered && (
                            <div className="mt-4 flex flex-col gap-2 border-t border-border-subtle pt-3 sm:flex-row sm:items-center sm:justify-between">
                                <p className="text-[11px] text-tertiary">提交后将自动继续对话</p>
                                <button
                                    type="button"
                                    disabled={locked}
                                    onClick={submitForm}
                                    className="inline-flex h-9 w-full items-center justify-center gap-1.5 rounded-xl bg-accent px-4 text-[12px] font-medium text-white shadow-sm transition-colors hover:bg-accent-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 disabled:opacity-60 sm:w-auto"
                                >
                                    <Send className="h-3.5 w-3.5" aria-hidden="true" />
                                    提交回答
                                </button>
                            </div>
                        )}
                    </div>
                )}
            </div>
        </div>
    );
}
