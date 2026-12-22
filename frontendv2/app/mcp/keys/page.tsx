import { McpKeysView } from "@/components/mcp-keys/keys-view";

/**
 * /mcp/keys — personal MCP API keys for third-party MCP clients / scripts.
 * Protected by the global RouteGuard (not in the public allow-list).
 */
export default function McpKeysPage() {
    return <McpKeysView />;
}
