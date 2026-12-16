import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { PaseoApi } from "@getpaseo/client";
import type { RpcInput } from "@getpaseo/plugin";
import { read, change, attention, signInCard, signInLink, cancelSignIn } from "./shared/contracts";
import { Store, digest } from "./server/store";
import { ProxyRuntime } from "./server/proxy";
import { agentTools, loopback, type Capabilities } from "./server/tools";
import { Endpoint } from "./server/endpoint";
import { SignInAttention } from "./server/attention";
import { invokePlugin } from "./server/daemon";
import { pluginCaller, type CallPlugin } from "./server/call-plugin/index";
import type { AttentionReporterOptions } from "./server/call-plugin/attention";

// `deps` replaces the cross-plugin call and the resend timer in tests.
export default function contribute(
  server: PluginServerContext,
  deps: { call?: CallPlugin; setTimer?: AttentionReporterOptions["setTimer"] } = {},
) {
  const home = process.env.PASEO_HOME || join(homedir(), ".paseo");
  const store = new Store(home);
  const rt = new ProxyRuntime(store);
  const endpoint = new Endpoint(rt, join(home, "plugin-data/lerenn/paseo-mcp-proxy/endpoint.key"));
  const signIns = new SignInAttention(rt, deps.call ?? pluginCaller(invokePlugin(home)), deps.setTimer);
  let last = 0;
  let unnamedKeys: Record<string, string> = {};
  let projectNames: Record<string, string> = {};
  async function discover(api: PaseoApi) {
    if (Date.now() - last < 30000) return;
    const { projects } = await api.projects.list();
    projectNames = Object.fromEntries(
      projects.map((p) => [p.projectRootPath, p.projectCustomName || p.projectDisplayName]),
    );
    unnamedKeys = Object.fromEntries(
      projects.flatMap((p) =>
        !p.projectCustomName && p.projectKey?.startsWith("remote:") ? [[p.projectRootPath, p.projectKey]] : [],
      ),
    );
    rt.projects = new Set(Object.keys(projectNames));
    for (const [id, connection] of rt.connections) {
      if (connection.scope && !rt.projects.has(connection.scope)) rt.remove(id);
    }
    last = Date.now();
  }
  const tick = () => {
    rt.reconcile("", true);
    endpoint.sync();
  };
  tick();
  const timer = setInterval(() => {
    tick();
    void signIns.sync();
  }, 3000);
  server.addHook("workspace.create.after", async (_event, { paseo }) => {
    last = 0;
    await discover(paseo);
  });
  async function scopeOf(agent: { workspaceId: string | null; cwd: string }, paseo: PaseoApi) {
    if (!agent.workspaceId) {
      await discover(paseo).catch(() => {});
      return (
        [...rt.projects]
          .filter((p) => agent.cwd === p || agent.cwd.startsWith(p + sep))
          .sort((a, b) => b.length - a.length)[0] ?? ""
      );
    }
    const w = await paseo.workspaces
      .ref(agent.workspaceId)
      .refresh()
      .catch(() => null);
    if (!w) return undefined;
    rt.projects.add(w.projectRootPath);
    return w.projectRootPath;
  }
  // A card appended during a turn folds into the collapsed tool calls, so cards wait for the turn to end.
  const cards = new Map<string, Map<string, { scope: string; name: string; title: string; url: string }>>();
  function card(agentId: string, data: { scope: string; name: string; title: string; url: string }) {
    if (!cards.has(agentId)) cards.set(agentId, new Map());
    cards.get(agentId)!.set(data.scope + "\n" + data.name, data);
  }
  server.addHook("agent.turn.after", async ({ agent }, { paseo }) => {
    const pending = cards.get(agent.id);
    cards.delete(agent.id);
    for (const data of pending?.values() ?? [])
      await paseo.agents
        .ref(agent.id)
        .timeline.append({ type: "plugin", id: randomUUID(), kind: signInCard.kind, version: signInCard.version, data })
        .catch(() => {});
  });
  server.addHook("agent.open.before", async ({ request }, { paseo }) => {
    if (request.purpose === "history") return;
    const scope = await scopeOf(request, paseo);
    if (scope === undefined) return;
    const taken = new Set(request.tools.map((t) => t.name));
    // Older hosts send no capabilities and always deliver attached tools.
    const capabilities = (request as { capabilities?: Capabilities }).capabilities;
    const managed = agentsManage(request)
      ? agentTools({ rt, store, apply, scopeOf, card, signIns }, taken, capabilities)
      : [];
    const { tools, instructions } = await rt.session(scope, taken);
    return {
      ...request,
      tools: [...request.tools, ...managed, ...tools],
      ...(instructions.length ? { appendSystemPrompt: [...(request.appendSystemPrompt ?? []), ...instructions] } : {}),
    };
  });
  server.handle(attention, async (_input, { paseo }) => {
    await discover(paseo);
    return { count: rt.attentionCount() };
  });
  server.handle(read, async ({ scope, overview }, { paseo }) => {
    await discover(paseo);
    if (scope && !rt.projects.has(scope)) throw Error("Unknown project");
    return { ...rt.reconcile(scope, overview), projectNames, unnamedKeys, callback: rt.callbacks.config()?.url };
  });
  function agentsManage(request: { background?: boolean }) {
    if (request.background) return false;
    try {
      return !!store.load("").agentTools;
    } catch {
      return false;
    }
  }
  async function apply({ action, name, scope, id, server: d, key, clientSecret, callback }: RpcInput<typeof change>) {
    if (scope && !rt.projects.has(scope)) throw Error("Unknown project");
    const config = store.load(scope);
    const prev = config.servers.find((s) => s.name === name);
    if (action === "hide" || action === "restore") {
      config.disabled = config.disabled.filter((n) => n !== name);
      if (action === "hide") config.disabled.push(name);
      store.write(scope, config);
    } else {
      if (action === "save" && prev && !id) throw Error("This MCP ID is already in use.");
      if ((prev ? digest(scope, prev) : undefined) !== id) throw Error("Definition changed. Review it again.");
      if (action === "save" && d && d.name === name) {
        const env = store.environment(scope);
        const approval = store.approval(scope, d, env);
        const binding = key || clientSecret !== undefined ? env.resolve(d).server : d;
        if (prev) {
          let resolved = prev;
          try {
            resolved = env.resolve(prev).server;
          } catch {}
          store.replace(scope, prev, d, resolved);
        }
        config.servers = config.servers.filter((s) => s.name !== name).concat(d);
        store.write(scope, config);
        if (d.oauthClient && !d.oauthClient.secretEnv && clientSecret !== undefined)
          store.setClientSecret(scope, d, clientSecret, binding);
        if (key && d.auth === "key" && !d.keyEnv) store.setApiKey(scope, d, key, binding);
        if (scope) store.trust(approval, scope);
        if (id) rt.remove(id);
      } else if (id && prev) {
        if (action === "disable" || action === "enable") store.setDisabled(scope, prev, action === "disable");
        if (action === "trust" && scope) store.trust(store.approval(scope, prev), scope);
        if (action === "remove") {
          config.servers = config.servers.filter((s) => s.name !== name);
          store.write(scope, config);
          store.forget(scope, prev);
        }
        if (action === "connect" || action === "disconnect") {
          store.setDisconnected(scope, prev, action === "disconnect");
          rt.remove(id);
          if (action === "disconnect") rt.log(scope, name, "Disconnected");
        }
        if (action === "cancelLogin") {
          const cancelled = !!rt.connections.get(id)?.cancelSignIn();
          void signIns.forget(id);
          return { cancelled };
        }
        if (action === "login" || action === "finishLogin") {
          const c = rt.connections.get(id);
          if (!c || (prev.auth !== "oauth" && prev.auth !== "auto")) throw Error("Enable and trust the server first");
          if (action === "finishLogin") {
            await c.finishSignIn(callback ?? "");
            return {};
          }
          return { url: await c.signIn() };
        }
      } else throw Error("Invalid server");
    }
    rt.reconcile(scope);
    return {};
  }
  server.handle(change, apply);
  // The attention row's button: a fresh link per press, or finish from the pasted callback address.
  server.handle(signInLink, async ({ id, callback }) => {
    const c = rt.connections.get(id);
    if (!c) throw Error("This MCP changed or was removed. Ask an agent to start the sign-in again.");
    const name = c.d.name;
    if (callback?.trim()) {
      await c.finishSignIn(callback.trim());
      rt.log(c.scope, name, "Signed in");
      void signIns.sync();
      return {};
    }
    const url = await c.signIn().finally(() => void signIns.sync());
    rt.log(c.scope, name, "Sign-in started");
    await signIns.relinked(id, loopback(url));
    return { url };
  });
  server.handle(cancelSignIn, async ({ id }) => {
    const c = rt.connections.get(id);
    const cancelled = !!c?.cancelSignIn();
    if (c && cancelled) rt.log(c.scope, c.d.name, "Sign-in cancelled");
    await signIns.forget(id);
    return { cancelled };
  });
  return () => {
    signIns.stop();
    clearInterval(timer);
    endpoint.close();
    rt.close();
  };
}
