import { homedir } from "node:os";
import { join, sep } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { PaseoApi } from "@getpaseo/client";
import { read, change, attention } from "./shared/contracts";
import { Store, digest } from "./server/store";
import { ProxyRuntime } from "./server/proxy";
import { Endpoint } from "./server/endpoint";

export default function contribute(server: PluginServerContext) {
  const home = process.env.PASEO_HOME || join(homedir(), ".paseo");
  const store = new Store(home);
  const rt = new ProxyRuntime(store);
  const endpoint = new Endpoint(rt, join(home, "plugin-data/lerenn/paseo-mcp-proxy/endpoint.key"));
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
  const timer = setInterval(tick, 3000);
  server.addHook("workspace.create.after", async (_event, { paseo }) => {
    last = 0;
    await discover(paseo);
  });
  server.addHook("agent.open.before", async ({ request }, { paseo }) => {
    if (request.purpose === "history") return;
    let scope = "";
    if (!request.workspaceId) {
      await discover(paseo).catch(() => {});
      scope =
        [...rt.projects]
          .filter((p) => request.cwd === p || request.cwd.startsWith(p + sep))
          .sort((a, b) => b.length - a.length)[0] ?? "";
    } else {
      const w = await paseo.workspaces
        .ref(request.workspaceId)
        .refresh()
        .catch(() => null);
      if (!w) return;
      scope = w.projectRootPath;
      rt.projects.add(scope);
    }
    const { tools, instructions } = await rt.session(scope, new Set(request.tools.map((t) => t.name)));
    return {
      ...request,
      tools: [...request.tools, ...tools],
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
    return { ...rt.reconcile(scope, overview), projectNames, unnamedKeys };
  });
  server.handle(change, async ({ action, name, scope, id, server: d, key, clientSecret, callback }) => {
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
  });
  return () => {
    clearInterval(timer);
    endpoint.close();
    rt.close();
  };
}
