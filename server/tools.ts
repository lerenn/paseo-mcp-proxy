import { setTimeout, clearTimeout } from "node:timers";
import type { PaseoApi } from "@getpaseo/client";
import type { RpcInput } from "@getpaseo/plugin";
import { defineAgentTool, type AgentToolContext, type AgentToolDefinition } from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  definition,
  groupCard,
  groupName,
  scopeKind,
  signInCard,
  trustCard,
  type change,
  type Row,
} from "../shared/contracts";
import { digest, type Store } from "./store";
import type { ProxyRuntime } from "./proxy";
import type { SignInAttention } from "./attention";
import { askKey, type NextStep } from "./next-step";

export type Capabilities = { tools?: boolean; disabledTools?: readonly string[] };
type Agent = AgentToolContext["agent"];
type Runtime = {
  rt: ProxyRuntime;
  store: Store;
  apply: (input: RpcInput<typeof change>, by?: { agent?: boolean }) => Promise<{ url?: string; cancelled?: boolean }>;
  scopeOf: (agent: Agent, paseo: PaseoApi) => Promise<string | undefined>;
  card: (agentId: string, item: { kind: string; version: number; key: string; data: Record<string, string> }) => void;
  signIns?: SignInAttention;
  nextStep?: NextStep;
};
// What the agent does after a step that waits for the user. MCP Proxy takes the next step and tells it.
const endTurn =
  "End your turn: MCP Proxy messages you here when it is done. Don't ask the user to tell you, and don't park a " +
  "task or a Done button for it.";
const mcp = z.string().describe("MCP ID, as returned by mcp_proxy_list");
const where = z
  .enum(["global", "project", "workspace"])
  .optional()
  .describe("Which definition to act on, when the ID exists in more than one. Default: the one this agent uses.");

function who(agent: Agent) {
  return "agent " + (agent.title ? JSON.stringify(agent.title) : agent.id.slice(0, 8));
}
// The scope a tool's `scope` argument names, seen from the agent's own scope.
function target(rt: ProxyRuntime, scope: string, kind: "global" | "group" | "project" | "workspace") {
  if (kind === "global" || kind === "group") return "";
  const found = rt.chain(scope).find((s) => s && scopeKind(s) === kind);
  if (found === undefined) throw Error("This agent has no " + kind + ".");
  return found;
}
// The definition the agent uses: workspace over project over global. `in` picks one scope instead.
function find(rt: ProxyRuntime, scope: string, name: string, kind?: z.infer<typeof where>) {
  const at = kind && target(rt, scope, kind);
  const rows = rt
    .reconcile(scope)
    .rows.filter((r) => r.server.name === name && (at === undefined || r.scope === at))
    .sort((a, b) => rt.rank(scope, b.scope) - rt.rank(scope, a.scope));
  if (!rows[0])
    throw Error("No MCP with ID " + name + (kind ? " in the " + kind : "") + ". Call mcp_proxy_list to see the IDs.");
  return rows[0];
}
async function settle(rt: ProxyRuntime, scope: string, name: string, kind?: z.infer<typeof where>) {
  let timer: NodeJS.Timeout | number | undefined;
  try {
    const id = find(rt, scope, name, kind).id;
    await Promise.race([
      rt.connections.get(id)?.refresh(),
      new Promise((resolve) => {
        timer = setTimeout(resolve, 5000);
      }),
    ]);
    return find(rt, scope, name, kind);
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
  if (!r.trusted) return " It stays off until the user trusts it.";
  if (r.status === "Sign in required") return " Call mcp_proxy_sign_in to sign in.";
  if (r.status === "Key required") return " Save it again with key or keyEnv.";
  return "";
}

export function agentTools(runtime: Runtime, taken: Set<string>) {
  const { rt, store, apply, scopeOf, card, signIns, nextStep } = runtime;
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
      return { isError: true, text: action + " failed: " + (error instanceof Error ? error.message : String(error)) };
    }
  }
  // How a row reads to an agent: where it is defined, and whether this agent gets it.
  function describe(scope: string, r: Row, used: Set<string>) {
    const kind = scopeKind(r.scope);
    return {
      name: r.server.name,
      displayName: r.server.displayName,
      scope: kind === "global" && r.server.groups ? "group" : kind,
      ...(r.server.groups ? { groups: r.server.groups } : {}),
      // This agent gets its tools: it wins for its ID here, is trusted and isn't disabled.
      used: used.has(r.id) && r.trusted && !r.disabled,
      trusted: r.trusted,
      status: r.status,
      tools: r.tools.length,
      server: r.server,
    };
  }
  const tools: AgentToolDefinition[] = [
    defineAgentTool({
      name: "mcp_proxy_list",
      title: "List MCPs",
      description:
        "List the MCPs of MCP Proxy that reach this agent's workspace: ID, scope (global, group, project or " +
        "workspace), whether this agent uses it, status, tool count and definition. A workspace MCP replaces a " +
        "project or global one with the same ID, and a project MCP a global one. Also returns the groups and the " +
        "group this workspace is in; global MCPs limited to groups reach only agents in those groups.",
      input: z.object({}),
      execute: async (_input, { agent, paseo }) => {
        const scope = await scopeOf(agent, paseo);
        if (!authorized()) return { isError: true, text: "Agent management is disabled." };
        if (scope === undefined) return { isError: true, text: "Cannot find this agent's workspace." };
        const { rows, errors } = rt.reconcile(scope);
        const used = new Set(rt.effective(scope).map((r) => r.id));
        let groups: { id: string; name: string }[] = [];
        try {
          groups = store.groups().map((g) => ({ id: g.name, name: groupName(g) }));
        } catch {}
        const result = {
          group: rt.groupOf(scope)?.name ?? null,
          groups,
          mcps: rows.map((r) => describe(scope, r, used)),
          errors,
        };
        return { text: JSON.stringify(result), structuredContent: result };
      },
    }),
    defineAgentTool({
      name: "mcp_proxy_save",
      title: "Add or update an MCP",
      description:
        "Add an MCP to MCP Proxy, or replace the one with the same ID in the same scope. scope global (the " +
        "default) reaches every agent; group reaches agents whose workspace or project is in one of `groups`; " +
        "project reaches every workspace of this project; workspace reaches only this workspace. A project or " +
        "workspace MCP stays off until the user trusts it: they get a card in this chat when this turn ends; once " +
        "they trust it, MCP Proxy starts its sign-in itself and messages you how it went. " +
        "Use transport http (or auto) with an HTTPS URL for remote MCPs, and auth auto or oauth when the " +
        "provider signs in through a browser; then call mcp_proxy_sign_in (not needed after a trust card). For " +
        "OAuth, list the scopes you need in scopes: without them the provider picks, often read-only. It works with " +
        "dynamic client registration, so no manual client is needed for it. Changing only scopes keeps the trust " +
        "and needs a new sign-in. Use stdio with a command in target and args for local MCPs. Prefer keyEnv or " +
        "${VAR} references in config over a raw key.",
      input: z.object({
        server: definition,
        scope: z.enum(["global", "group", "project", "workspace"]).default("global"),
        groups: z
          .array(z.string())
          .min(1)
          .optional()
          .describe("Group IDs, for scope group. Default: the group this workspace is in."),
        key: z.string().min(1).optional().describe("API key to store, for auth key without keyEnv"),
        clientSecret: z.string().trim().min(1).optional().describe("Client secret of a manual OAuth client"),
      }),
      execute: ({ server: given, scope: kind, groups, key, clientSecret }, { agent, paseo }) =>
        run(agent, paseo, "Save", async (scope) => {
          const at = target(rt, scope, kind);
          let server = given;
          if (kind === "group") {
            const chosen = groups ?? (rt.groupOf(scope) ? [rt.groupOf(scope)!.name] : undefined);
            if (!chosen) throw Error("This workspace is in no group. Name the groups.");
            server = { ...given, groups: chosen };
          }
          const prev = store.load(at).servers.find((s) => s.name === server.name);
          let wasTrusted = false;
          try {
            wasTrusted = !!at && !!prev && store.trusted(store.approval(at, prev));
          } catch {}
          await apply(
            {
              action: "save",
              scope: at,
              name: server.name,
              id: prev ? digest(at, prev) : undefined,
              server,
              key,
              clientSecret,
            },
            { agent: true },
          );
          const where = at ? scopeKind(at) : kind;
          const row = await settle(rt, scope, server.name, at ? (where as "project" | "workspace") : "global");
          const title = server.displayName ?? server.name;
          if (row && !row.trusted) {
            nextStep?.asked(askKey(row.scope, row.server.name), "trust", agent.id, title);
            card(agent.id, {
              ...trustCard,
              key: row.scope + "\n" + row.server.name,
              data: { scope: row.scope, name: row.server.name, title, id: row.id },
            });
          }
          const winner = rt.effective(scope).find((r) => r.server.name === server.name);
          // A scope-only change of a trusted workspace or project MCP keeps its trust (see keepsTrust).
          const kept = wasTrusted && !!row?.trusted && JSON.stringify(prev) !== JSON.stringify(server);
          const notes = [
            kept
              ? "Only its scopes changed, so it stays trusted." +
                (row!.status === "Sign in required"
                  ? " Call mcp_proxy_sign_in so the user approves the new scopes."
                  : "")
              : "",
            kept
              ? ""
              : row && !row.trusted
                ? "It stays off until the user trusts it: when this turn ends they get a card in this chat. Once " +
                  "they do, MCP Proxy starts the sign-in itself if it needs one. " +
                  endTurn
                : next(row).trim(),
            winner && row && winner.id !== row.id
              ? "A more specific " + scopeKind(winner.scope) + " MCP with this ID wins here."
              : "",
            server.groups && !winner
              ? "This workspace is not in " + server.groups.join(", ") + ", so this agent doesn't get it."
              : "",
          ].filter(Boolean);
          return {
            scope: at,
            name: server.name,
            done: prev ? "Updated" : "Added",
            text:
              (prev ? "Updated " : "Added ") +
              server.name +
              (server.groups ? " for groups " + server.groups.join(", ") : at ? " to this " + where : "") +
              ". Status: " +
              (row?.status ?? "Connecting") +
              "." +
              (notes.length ? " " + notes.join(" ") : ""),
          };
        }),
    }),
    defineAgentTool({
      name: "mcp_proxy_change",
      title: "Connect, disconnect, enable, disable or remove an MCP",
      description:
        "connect or disconnect an MCP, enable or disable it on this daemon, remove it with its saved " +
        "credentials, or cancel a sign-in that is waiting for the user. Acts on the definition this agent uses " +
        "unless scope names another.",
      input: z.object({
        name: mcp,
        action: z.enum(["connect", "disconnect", "enable", "disable", "remove", "cancel"]),
        scope: where,
      }),
      execute: ({ name, action, scope: kind }, { agent, paseo }) =>
        run(agent, paseo, action[0].toUpperCase() + action.slice(1), async (scope) => {
          const row = find(rt, scope, name, kind);
          if (action === "cancel") {
            const { cancelled } = await apply(
              { action: "cancelLogin", scope: row.scope, name, id: row.id },
              { agent: true },
            );
            return {
              scope: row.scope,
              name,
              done: cancelled ? "Sign-in cancelled" : "",
              text: cancelled
                ? "Cancelled the sign-in to " + name + ". Status: Sign in required."
                : "No sign-in to " + name + " is waiting. Nothing to cancel.",
            };
          }
          await apply({ action, scope: row.scope, name, id: row.id }, { agent: true });
          const at = scopeKind(row.scope);
          const after = action === "remove" ? undefined : await settle(rt, scope, name, at);
          const done = { connect: "Connected", disconnect: "Disconnected", enable: "Enabled", disable: "Disabled" };
          return {
            scope: row.scope,
            name,
            done: action === "remove" ? "Removed" : done[action],
            text:
              action === "remove"
                ? "Removed " + (row.scope ? "the " + at + " MCP " : "") + name + "."
                : name + " status: " + after?.status + "." + next(after),
          };
        }),
    }),
    defineAgentTool({
      name: "mcp_proxy_join_group",
      title: "Ask to put this workspace in a group",
      description:
        "Ask the user to put this workspace (or its whole project) in a group, so its agents get that group's " +
        "MCPs. Nothing changes until the user presses the button on the card they get in this chat when this " +
        "turn ends. A workspace's own group wins over its project's.",
      input: z.object({
        group: z.string().describe("Group ID or name, as mcp_proxy_list returns them"),
        scope: z.enum(["workspace", "project"]).default("workspace"),
      }),
      execute: ({ group, scope: kind }, { agent, paseo }) =>
        run(agent, paseo, "Group request", async (scope) => {
          const at = target(rt, scope, kind);
          const g = store.groups().find((g) => g.name === group || groupName(g).toLowerCase() === group.toLowerCase());
          if (!g)
            throw Error(
              "No group " +
                group +
                ". Groups: " +
                store
                  .groups()
                  .map((g) => groupName(g))
                  .join(", ") +
                ".",
            );
          const title =
            kind === "workspace"
              ? rt.workspaces.get(at)?.name || "this workspace"
              : at.split(/[\\/]/).filter(Boolean).pop() || at;
          card(agent.id, {
            ...groupCard,
            key: at,
            data: { scope: at, title, group: g.name, groupTitle: groupName(g) },
          });
          return {
            scope: "",
            name: g.name,
            done: "",
            text:
              "When this turn ends, the user gets a card in this chat to put " +
              (kind === "workspace" ? "this workspace" : "this project") +
              " in " +
              groupName(g) +
              ". Nothing changes until they press it. New agents there get the group's MCPs after that.",
          };
        }),
    }),
    defineAgentTool({
      name: "mcp_proxy_sign_in",
      title: "Sign in to an MCP",
      description:
        "Start the browser sign-in of an MCP. When this turn ends, the user gets a card in this chat with a button " +
        "that opens the sign-in page; the link expires in ten minutes. When the sign-in ends, MCP Proxy messages " +
        "you here: connected with its tool count, failed with the reason, or cancelled. " +
        endTurn,
      input: z.object({ name: mcp, scope: where }),
      execute: ({ name, scope: kind }, { agent, paseo }) =>
        run(agent, paseo, "Sign-in", async (scope) => {
          const row = find(rt, scope, name, kind);
          const { url } = await apply({ action: "login", scope: row.scope, name, id: row.id }, { agent: true });
          if (!url) throw Error("No sign-in page");
          const title = row.server.displayName ?? name;
          nextStep?.asked(askKey(row.scope, name), "signIn", agent.id, title);
          card(agent.id, { ...signInCard, key: row.scope + "\n" + name, data: { scope: row.scope, name, title, url } });
          void signIns?.asked({ id: row.id, agentId: agent.id, title, paste: loopback(url) });
          return {
            scope: row.scope,
            name,
            done: "Sign-in started",
            // The card carries the link; the chat never shows its state value.
            text:
              "When this turn ends, the user gets a card in this chat that opens the sign-in page for " +
              title +
              ". MCP Proxy messages you here when the sign-in ends. " +
              endTurn +
              (loopback(url)
                ? " If the user pastes the address their browser showed after consent, call " +
                  "mcp_proxy_finish_sign_in with it."
                : ""),
          };
        }),
    }),
    defineAgentTool({
      name: "mcp_proxy_finish_sign_in",
      title: "Finish an MCP sign-in",
      description:
        "Finish a sign-in with the full callback address the browser opened after consent, when the browser " +
        "could not reach the daemon. Use it within ten minutes of mcp_proxy_sign_in.",
      input: z.object({
        name: mcp,
        callback: z.string().describe("Full callback URL from the browser address bar"),
        scope: where,
      }),
      execute: ({ name, callback, scope: kind }, { agent, paseo }) =>
        run(agent, paseo, "Sign-in", async (scope) => {
          const row = find(rt, scope, name, kind);
          const key = askKey(row.scope, name);
          nextStep?.finishing(key, agent.id, true);
          try {
            await apply({ action: "finishLogin", scope: row.scope, name, id: row.id, callback }, { agent: true });
          } catch (error) {
            nextStep?.finishing(key, agent.id, false);
            throw error;
          }
          const after = await settle(rt, scope, name, scopeKind(row.scope));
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
    if (taken.has(t.name)) return false;
    taken.add(t.name);
    return true;
  });
}
