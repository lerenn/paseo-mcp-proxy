import { setTimeout, clearTimeout } from "node:timers";
import type { PaseoApi } from "@getpaseo/client";
import type { RpcInput } from "@getpaseo/plugin";
import { defineAgentTool, type AgentToolContext, type AgentToolDefinition } from "@getpaseo/plugin/server";
import { z } from "zod";
import { definition, signInCard, type change, type Row } from "../shared/contracts";
import { digest, type Store } from "./store";
import type { ProxyRuntime } from "./proxy";
import type { SignInAttention } from "./attention";

export type Capabilities = {
  tools?: boolean;
  disabledTools?: readonly string[];
};
type Agent = AgentToolContext["agent"];
type Runtime = {
  rt: ProxyRuntime;
  store: Store;
  apply: (input: RpcInput<typeof change>) => Promise<{ url?: string; cancelled?: boolean }>;
  scopeOf: (agent: Agent, paseo: PaseoApi) => Promise<string | undefined>;
  card: (agentId: string, data: z.infer<typeof signInCard.schema>) => void;
  signIns?: SignInAttention;
};
const mcp = z.string().describe("MCP ID, as returned by mcp_proxy_list");

function who(agent: Agent) {
  return "agent " + (agent.title ? JSON.stringify(agent.title) : agent.id.slice(0, 8));
}
function describe(r: Row) {
  return {
    name: r.server.name,
    displayName: r.server.displayName,
    scope: r.scope ? "project" : "global",
    status: r.status,
    tools: r.tools.length,
    server: r.server,
  };
}
// A project definition replaces the global one with the same ID, as in sessions.
function find(rt: ProxyRuntime, scope: string, name: string) {
  const rows = rt.reconcile(scope).rows.filter((r) => r.server.name === name);
  const row = rows.find((r) => r.scope) ?? rows[0];
  if (!row) throw Error("No MCP with ID " + name + ". Call mcp_proxy_list to see the IDs.");
  return row;
}
async function settle(rt: ProxyRuntime, scope: string, name: string) {
  let timer: NodeJS.Timeout | number | undefined;
  try {
    const id = find(rt, scope, name).id;
    await Promise.race([
      rt.connections.get(id)?.refresh(),
      new Promise((resolve) => {
        timer = setTimeout(resolve, 5000);
      }),
    ]);
    return find(rt, scope, name);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}
// Only a loopback callback can be out of the browser's reach, so only then does the user paste it.
export function loopback(signInUrl: string) {
  try {
    const host = new URL(new URL(signInUrl).searchParams.get("redirect_uri") ?? "").hostname;
    return ["127.0.0.1", "localhost", "[::1]"].includes(host);
  } catch {
    return false;
  }
}
function next(r?: Row) {
  if (!r) return "";
  if (r.status === "Sign in required") return " Call mcp_proxy_sign_in to sign in.";
  if (r.status === "Key required") return " Save it again with key or keyEnv.";
  return "";
}

export function agentTools(runtime: Runtime, taken: Set<string>, capabilities?: Capabilities) {
  const { rt, store, apply, scopeOf, card, signIns } = runtime;
  if (capabilities?.tools === false) return [];
  // An open session retains its tools after the owner revokes access.
  function authorized() {
    try {
      return store.load("").agentTools === true;
    } catch {
      return false;
    }
  }
  // Every change goes through the same handler as the MCP Proxy screen, and lands in Activity.
  async function run(
    agent: Agent,
    paseo: PaseoApi,
    action: string,
    work: (scope: string) => Promise<{ text: string; scope: string; name: string; done: string }>,
  ) {
    const scope = await scopeOf(agent, paseo);
    if (!authorized()) return { isError: true, text: "Agent management is disabled." };
    if (scope === undefined) return { isError: true, text: "Cannot find this agent's workspace." };
    try {
      const { text, scope: where, name, done } = await work(scope);
      if (done) rt.log(where, name, done + " by " + who(agent));
      return { text };
    } catch (error) {
      return {
        isError: true,
        text: action + " failed: " + (error instanceof Error ? error.message : String(error)),
      };
    }
  }
  const tools: AgentToolDefinition[] = [
    defineAgentTool({
      name: "mcp_proxy_list",
      title: "List MCPs",
      description:
        "List the MCPs of MCP Proxy that this agent's workspace uses: ID, scope (global or project), status, " +
        "tool count and definition. A project MCP replaces a global one with the same ID.",
      input: z.object({}),
      execute: async (_input, { agent, paseo }) => {
        const scope = await scopeOf(agent, paseo);
        if (!authorized()) return { isError: true, text: "Agent management is disabled." };
        if (scope === undefined) return { isError: true, text: "Cannot find this agent's workspace." };
        const { rows, errors } = rt.reconcile(scope);
        const result = { mcps: rows.map(describe), errors };
        return { text: JSON.stringify(result), structuredContent: result };
      },
    }),
    defineAgentTool({
      name: "mcp_proxy_save",
      title: "Add or update an MCP",
      description:
        "Add an MCP to the global MCP Proxy config, or replace the one with the same ID. Every agent gets its " +
        "tools. Use transport http (or auto) with an HTTPS URL for remote MCPs, and auth auto or oauth when the " +
        "provider signs in through a browser; then call mcp_proxy_sign_in. Use stdio with a command in target " +
        "and args for local MCPs. Prefer keyEnv or ${VAR} references in config over a raw key.",
      input: z.object({
        server: definition,
        key: z.string().min(1).optional().describe("API key to store, for auth key without keyEnv"),
        clientSecret: z.string().trim().min(1).optional().describe("Client secret of a manual OAuth client"),
      }),
      execute: ({ server, key, clientSecret }, { agent, paseo }) =>
        run(agent, paseo, "Save", async (scope) => {
          const prev = store.load("").servers.find((s) => s.name === server.name);
          await apply({
            action: "save",
            scope: "",
            name: server.name,
            id: prev ? digest("", prev) : undefined,
            server,
            key,
            clientSecret,
          });
          const row = await settle(rt, "", server.name);
          const shadowed = scope && find(rt, scope, server.name).scope ? " This project overrides it." : "";
          return {
            scope: "",
            name: server.name,
            done: prev ? "Updated" : "Added",
            text:
              (prev ? "Updated " : "Added ") +
              server.name +
              ". Status: " +
              (row?.status ?? "Connecting") +
              "." +
              shadowed +
              next(row),
          };
        }),
    }),
    defineAgentTool({
      name: "mcp_proxy_change",
      title: "Connect, disconnect, enable, disable or remove an MCP",
      description:
        "connect or disconnect an MCP, enable or disable it on this daemon, remove a global MCP with its " +
        "saved credentials, or cancel a sign-in that is waiting for the user.",
      input: z.object({
        name: mcp,
        action: z.enum(["connect", "disconnect", "enable", "disable", "remove", "cancel"]),
      }),
      execute: ({ name, action }, { agent, paseo }) =>
        run(agent, paseo, action[0].toUpperCase() + action.slice(1), async (scope) => {
          if (action === "cancel") {
            const row = find(rt, scope, name);
            const { cancelled } = await apply({ action: "cancelLogin", scope: row.scope, name, id: row.id });
            return {
              scope: row.scope,
              name,
              done: cancelled ? "Sign-in cancelled" : "",
              text: cancelled
                ? "Cancelled the sign-in to " + name + ". Status: Sign in required."
                : "No sign-in to " + name + " is waiting. Nothing to cancel.",
            };
          }
          const row =
            action === "remove" ? rt.reconcile("").rows.find((r) => r.server.name === name) : find(rt, scope, name);
          if (!row) throw Error("No global MCP with ID " + name + ". Project MCPs are removed from the project file.");
          await apply({ action, scope: row.scope, name, id: row.id });
          const after = action === "remove" ? undefined : await settle(rt, row.scope, name);
          const done = {
            connect: "Connected",
            disconnect: "Disconnected",
            enable: "Enabled",
            disable: "Disabled",
          };
          return {
            scope: row.scope,
            name,
            done: action === "remove" ? "Removed" : done[action],
            text:
              action === "remove" ? "Removed " + name + "." : name + " status: " + after?.status + "." + next(after),
          };
        }),
    }),
    defineAgentTool({
      name: "mcp_proxy_sign_in",
      title: "Sign in to an MCP",
      description:
        "Start the browser sign-in of an MCP and return the link. When this turn ends, the user gets a card in " +
        "this chat with a button that opens the sign-in page. The card turns to connected when sign-in completes. The link " +
        "expires in five minutes.",
      input: z.object({ name: mcp }),
      execute: ({ name }, { agent, paseo }) =>
        run(agent, paseo, "Sign-in", async (scope) => {
          const row = find(rt, scope, name);
          const { url } = await apply({
            action: "login",
            scope: row.scope,
            name,
            id: row.id,
          });
          if (!url) throw Error("No sign-in page");
          const title = row.server.displayName ?? name;
          card(agent.id, { scope: row.scope, name, title, url });
          void signIns?.asked(name, { id: row.id, agentId: agent.id, title, paste: loopback(url) });
          return {
            scope: row.scope,
            name,
            done: "Sign-in started",
            text:
              "When this turn ends, the user gets a card in this chat that opens the sign-in page. Sign-in page for " +
              title +
              ": " +
              url +
              "\nAgents opened after sign-in get its tools." +
              (loopback(url)
                ? " If the browser cannot reach the daemon after consent, ask the user for the full address from " +
                  "the browser and call mcp_proxy_finish_sign_in."
                : ""),
          };
        }),
    }),
    defineAgentTool({
      name: "mcp_proxy_finish_sign_in",
      title: "Finish an MCP sign-in",
      description:
        "Finish a sign-in with the full callback address the browser opened after consent, when the browser " +
        "could not reach the daemon. Use it within five minutes of mcp_proxy_sign_in.",
      input: z.object({
        name: mcp,
        callback: z.string().describe("Full callback URL from the browser address bar"),
      }),
      execute: ({ name, callback }, { agent, paseo }) =>
        run(agent, paseo, "Sign-in", async (scope) => {
          const row = find(rt, scope, name);
          await apply({
            action: "finishLogin",
            scope: row.scope,
            name,
            id: row.id,
            callback,
          });
          const after = await settle(rt, row.scope, name);
          return {
            scope: row.scope,
            name,
            done: "Signed in",
            text: "Signed in to " + name + ". Status: " + (after?.status ?? "Connecting") + ".",
          };
        }),
    }),
  ];
  return tools.filter((t) => {
    if (taken.has(t.name) || capabilities?.disabledTools?.includes(t.name)) return false;
    taken.add(t.name);
    return true;
  });
}
