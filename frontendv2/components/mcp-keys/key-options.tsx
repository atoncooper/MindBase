import { useState } from "react";
import { Check, ClipboardCheck, Clock, Eye, NotebookText, PanelsTopLeft } from "lucide-react";
import { EXPIRY_OPTIONS, expiryValue, formatDateTime, type ExpiryChoice } from "./key-utils";
import { isKnownTool, MCP_TOOL_GROUPS, MCP_TOOL_NAMES, normalizeToolNames } from "./tool-catalog";

type PickerProps<T> = { value: T; disabled: boolean; onChange: (value: T) => void };

export function ExpiryPicker({ value, original, disabled, onChange }: PickerProps<ExpiryChoice> & { original?: string | null }) {
    const [previewTime] = useState(() => Date.now());
    const options: readonly ExpiryChoice[] = original ? ["keep", ...EXPIRY_OPTIONS] : EXPIRY_OPTIONS;
    const expiry = value === "keep" ? original : expiryValue(value, previewTime);
    return (
        <fieldset disabled={disabled} className="mt-5 min-w-0">
            <legend className="text-sm font-medium text-[#24364c]">过期时间</legend>
            <div className="mt-2 flex flex-wrap gap-2">
                {options.map((choice) => (
                    <label key={choice} className="cursor-pointer">
                        <input className="peer sr-only" type="radio" name="expiry" checked={value === choice}
                            onChange={() => onChange(choice)} />
                        <span className="inline-flex h-9 min-w-[68px] items-center justify-center rounded-[8px] border border-[#dbe1e9] bg-white px-3 text-[13px] font-medium text-[#42556c] hover:border-[#90b4f5] peer-checked:border-[#4281e9] peer-checked:bg-[#edf4ff] peer-checked:text-[#084fb8] peer-focus-visible:ring-2 peer-focus-visible:ring-blue-400 peer-disabled:opacity-60">
                            {choice === "keep" ? "保留原时间" : choice === "never" ? "永不过期" : choice + " 天"}
                        </span>
                    </label>
                ))}
            </div>
            <p aria-live="polite" className="mt-2 flex items-center gap-1.5 text-xs leading-5 text-[#607187]">
                <Clock size={13} className="shrink-0" />
                {value === "never" ? "不会自动到期。请定期检查权限，停用时及时撤销。" :
                    value === "keep" ? "原到期时间 " + formatDateTime(expiry) :
                        "从保存时起计算，预计 " + formatDateTime(expiry).slice(0, 10) + " 到期"}
            </p>
        </fieldset>
    );
}

const categories = {
    board: { title: "白板", Icon: PanelsTopLeft },
    note: { title: "笔记", Icon: NotebookText },
    quiz: { title: "测验", Icon: ClipboardCheck },
};
const readOnly = ["list_notes", "get_note", "list_boards", "get_board"];

export function ToolPermissions({ value, original, disabled, onChange }: PickerProps<string[]> & { original?: string[] | null }) {
    const selected = new Set(value);
    const extras = normalizeToolNames(original).filter((name) => !isKnownTool(name));
    const onlyReads = value.length === readOnly.length && readOnly.every((t) => selected.has(t));
    const all = [...MCP_TOOL_NAMES, ...extras];

    function toggle(names: string[]) {
        const next = new Set(selected);
        const remove = names.every((name) => selected.has(name));
        for (const name of names) {
            if (remove) next.delete(name);
            else next.add(name);
        }
        onChange([...next]);
    }

    return (
        <fieldset disabled={disabled} className="mt-6 min-w-0">
            <legend className="sr-only">工具权限</legend>
            <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="flex items-center gap-2 text-sm font-medium text-[#24364c]">
                    工具权限
                    <span aria-live="polite" className="text-xs font-normal tabular-nums text-[#607187]">已选 {value.length} / {all.length}</span>
                </h3>
                <div className="flex flex-wrap items-center gap-3 text-xs">
                    <button type="button" aria-pressed={onlyReads} onClick={() => onChange([...readOnly])}
                        className="inline-flex items-center gap-1.5 rounded-[7px] bg-[#edf4ff] px-2.5 py-2 font-medium text-[#0b57d0] hover:bg-[#dceaff] aria-pressed:bg-[#0b57d0] aria-pressed:text-white">
                        <Eye size={14} />仅读取笔记和白板
                    </button>
                    <button type="button" disabled={value.length === all.length} onClick={() => onChange(all)}
                        className="py-2 text-[#0b57d0] hover:underline disabled:opacity-40">全选</button>
                    <button type="button" disabled={!value.length} onClick={() => onChange([])}
                        className="py-2 text-[#53647a] hover:underline disabled:opacity-40">清空</button>
                </div>
            </div>
            <div className="mt-2 divide-y divide-[#e4e9f0] overflow-hidden rounded-[12px] border border-[#dce3ed]">
                {MCP_TOOL_GROUPS.map(({ key, tools }) => {
                    const { title, Icon } = categories[key];
                    const names = tools.map((t) => t.name);
                    const count = names.filter((t) => selected.has(t)).length;
                    return (
                        <div key={key} role="group" aria-label={title} className="grid items-start gap-3 p-3 sm:p-4 md:grid-cols-[126px_minmax(0,1fr)]">
                            <div className="flex items-center justify-between md:block">
                                <div className="flex items-center gap-2 text-[13px] font-medium text-[#24364c] md:pt-1.5">
                                    <Icon size={16} className="text-[#53739e]" />{title}
                                    <span className="text-xs tabular-nums text-[#667990]">{count}/{tools.length}</span>
                                </div>
                                <button type="button" onClick={() => toggle(names)}
                                    className="text-xs text-[#0b57d0] hover:underline md:ml-6 md:mt-1">
                                    {count === tools.length ? "取消全组" : "全选本组"}
                                </button>
                            </div>
                            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                                {tools.map(({ name, label }) => {
                                    const isDelete = name === "delete_board";
                                    const active = selected.has(name);
                                    return (
                                        <label key={name} title={name} className={"flex min-h-10 cursor-pointer items-center gap-2 rounded-[8px] border px-2 py-2 text-[13px] transition-colors focus-within:ring-2 focus-within:ring-blue-300 sm:px-3 " +
                                            (isDelete ? (active ? "border-red-300 bg-red-50 text-red-700" : "border-[#e1e6ed] text-red-700 hover:border-red-300") :
                                                active ? "border-[#9cbef7] bg-[#eff5ff] text-[#144ea6]" : "border-[#e1e6ed] text-[#36485f] hover:border-[#a6bedf]")}>
                                            <input type="checkbox" className="sr-only" checked={active} onChange={() => toggle([name])} />
                                            <span aria-hidden="true" className={"grid size-4 shrink-0 place-items-center rounded-[4px] border " +
                                                (!active ? "border-[#b6c1d0] bg-white" : isDelete ? "border-red-600 bg-red-600" : "border-[#1662d4] bg-[#1662d4]")}>
                                                {active && <Check size={12} strokeWidth={3} color="white" />}
                                            </span>
                                            {label}
                                        </label>
                                    );
                                })}
                            </div>
                        </div>
                    );
                })}
                {extras.length > 0 && (
                    <div className="space-y-2 p-4 text-[13px] text-[#36485f]">
                        <p>其他已配置工具</p>
                        {extras.map((name) => (
                            <label key={name} className="flex items-center gap-2 break-all">
                                <input type="checkbox" checked={selected.has(name)} onChange={() => toggle([name])} />{name}
                            </label>
                        ))}
                    </div>
                )}
            </div>
            <p className={"mt-2 text-xs leading-5 " + (selected.has("delete_board") ? "text-red-700" : "text-[#607187]")}>
                {selected.has("delete_board") ? "已允许客户端删除白板，请确认该客户端确实需要此权限。" :
                    onlyReads ? "客户端只能查询笔记和白板，无法写入或删除内容。" : "请至少选择一项权限。悬停在权限名称上可查看工具标识。"}
            </p>
        </fieldset>
    );
}
