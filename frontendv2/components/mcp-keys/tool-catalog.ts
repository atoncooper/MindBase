/**
 * Content-domain MCP tools a personal access key can allow (12 tools).
 *
 * Chinese labels intentionally match the OAuth consent page
 * (components/oauth/authorize-utils.ts SCOPE_LABELS) so the same permission
 * reads the same in both flows. API keys do not use OAuth scopes: the key's
 * allowedTools holds the bare tool names below.
 */
export interface McpToolOption {
    name: string;
    label: string;
}

export interface McpToolGroup {
    key: "board" | "note" | "quiz";
    /** Group heading, with the raw category in parentheses like the admin console. */
    label: string;
    tools: readonly McpToolOption[];
}

export const MCP_TOOL_GROUPS: readonly McpToolGroup[] = [
    {
        key: "board",
        label: "白板（board）",
        tools: [
            { name: "list_boards", label: "列出/搜索白板" },
            { name: "get_board", label: "读取白板" },
            { name: "create_board", label: "创建白板" },
            { name: "update_board", label: "更新白板" },
            { name: "delete_board", label: "删除白板" },
            { name: "pin_board", label: "置顶白板" },
        ],
    },
    {
        key: "note",
        label: "笔记（note）",
        tools: [
            { name: "save_note", label: "保存笔记" },
            { name: "list_notes", label: "列出笔记" },
            { name: "get_note", label: "读取笔记" },
            { name: "update_note", label: "更新笔记" },
        ],
    },
    {
        key: "quiz",
        label: "测验（quiz）",
        tools: [
            { name: "save_quiz", label: "保存测验" },
            { name: "save_grading", label: "保存批改" },
        ],
    },
];

export const MCP_TOOL_OPTIONS: readonly McpToolOption[] = MCP_TOOL_GROUPS.flatMap((group) => [...group.tools]);

export const MCP_TOOL_NAMES: readonly string[] = MCP_TOOL_OPTIONS.map((tool) => tool.name);

const TOOL_LABEL_BY_NAME: ReadonlyMap<string, string> = new Map(
    MCP_TOOL_OPTIONS.map((tool) => [tool.name, tool.label]),
);

/** Chinese label for a known tool, or null when the server returned an unrecognized name. */
export function toolLabel(name: string): string | null {
    return TOOL_LABEL_BY_NAME.get(name) ?? null;
}

export function isKnownTool(name: string): boolean {
    return TOOL_LABEL_BY_NAME.has(name);
}

/** Deduplicate non-empty tool names while preserving their original order. */
export function normalizeToolNames(raw: readonly unknown[] | null | undefined): string[] {
    if (!Array.isArray(raw)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const value of raw) {
        if (typeof value !== "string") continue;
        const name = value.trim();
        if (!name || seen.has(name)) continue;
        seen.add(name);
        out.push(name);
    }
    return out;
}

/** Selected known tools in the canonical catalog order (stable request body). */
export function orderSelectedTools(selected: readonly string[]): string[] {
    const chosen = new Set(selected);
    return MCP_TOOL_NAMES.filter((name) => chosen.has(name));
}
