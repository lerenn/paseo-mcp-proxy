import type { PluginClientContext } from "@getpaseo/plugin/client";
import { McpProxyScreen, McpProxySidebarItem, SCREEN_ID } from "./client/screen";
import { mcpIcon } from "./client/icons";

export default function contribute(client: PluginClientContext) {
  const screen = client.addScreen({ id: SCREEN_ID, title: "MCP Proxy", Component: McpProxyScreen });
  const sidebar = client.addSidebarHeaderItem({ id: "mcp-proxy", title: "MCP Proxy", Component: McpProxySidebarItem });
  const command = client.addCommandCenterItem({
    id: "open-mcp-proxy",
    title: "Open MCP Proxy",
    icon: { svg: mcpIcon },
    keywords: ["mcp", "proxy", "server", "tools", "oauth"],
    context: "global",
    onSelect({ openScreen }) {
      openScreen({ screenId: SCREEN_ID });
    },
  });
  return () => {
    command();
    sidebar();
    screen();
  };
}
