import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import {
  CLIENT_SPECIFIER,
  DEFAULT_LISTEN,
  findWebSocket,
  resolveEndpoint,
  webSocketFactory,
} from "./daemon-endpoint/index.mjs";
import { PluginUnreachableError, type InvokePluginRpc } from "./call-plugin/index";

type Client = {
  connect(): Promise<void>;
  close(): Promise<void>;
  invokePluginRpc?(pluginId: string, method: string, input: unknown): Promise<unknown>;
};

function read(path: string) {
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return undefined;
  }
}

// The host's own client, so the protocol always matches the daemon.
function hostClient(): new (options: Record<string, unknown>) => Client {
  try {
    return createRequire(process.argv[1]!)(CLIENT_SPECIFIER).DaemonClient;
  } catch {
    return createRequire(import.meta.url)(CLIENT_SPECIFIER).DaemonClient;
  }
}

function options(home: string) {
  let listen: string | undefined;
  try {
    listen = JSON.parse(read(join(home, "config.json")) ?? "{}").daemon?.listen;
  } catch {}
  const endpoint = resolveEndpoint(listen, process.env, home);
  const WebSocket = findWebSocket();
  const password =
    process.env.PASEO_PASSWORD || (process.env.PASEO_PASSWORD_FILE ? read(process.env.PASEO_PASSWORD_FILE) : undefined);
  // The local credential belongs to the daemon that wrote paseo.pid; use it only for that listener.
  let lock: string | undefined;
  try {
    lock = JSON.parse(read(join(home, "paseo.pid")) ?? "{}").listen;
  } catch {}
  const local =
    !process.env.PASEO_DAEMON_URL && typeof lock === "string" && lock.trim() === (listen?.trim() || DEFAULT_LISTEN);
  return {
    url: endpoint.url,
    clientId: "paseo-mcp-proxy",
    clientType: "cli",
    reconnect: { enabled: false },
    connectTimeoutMs: 5000,
    suppressSendErrors: true,
    ...(WebSocket ? { webSocketFactory: webSocketFactory(WebSocket, endpoint) } : {}),
    ...(password ? { password } : local ? { localCredential: () => read(join(home, "local-credential")) } : {}),
  };
}

/**
 * Calls another plugin's RPC on a connection opened for that one call and closed after it, so nothing stays open
 * while there is nothing to send. A connection that doesn't open is "couldn't ask", never "not installed".
 */
export function invokePlugin(home: string): InvokePluginRpc {
  return async (pluginId, method, input) => {
    let client: Client | undefined;
    try {
      client = new (hostClient())(options(home));
      await client.connect();
    } catch (error) {
      await client?.close().catch(() => {});
      throw new PluginUnreachableError(error instanceof Error ? error.message : String(error));
    }
    try {
      if (!client.invokePluginRpc) throw new PluginUnreachableError("This Paseo cannot call other plugins.");
      return await client.invokePluginRpc(pluginId, method, input);
    } finally {
      await client.close().catch(() => {});
    }
  };
}
