import { afterAll, afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { AgentToolDefinition, PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { Store, digest } from "./store";
import { attention, cancelSignIn, change, read, signInLink } from "../shared/contracts";
import { loopback } from "./tools";
import { signInView } from "../client/sign-in-state";
import { pluginCaller, type CallPlugin, type InvokePluginRpc } from "./call-plugin/index";
import type { AttentionItem } from "./call-plugin/attention";

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const fn of cleanup.reverse()) await fn();
  cleanup.length = 0;
});
async function listen(server: ReturnType<typeof createServer>) {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  if (typeof address !== "object" || !address) throw Error();
  return "http://127.0.0.1:" + address.port;
}
// An MCP behind browser OAuth with dynamic client registration.
async function oauthMcp({ token = "token", refuse = false } = {}) {
  const mcp = new McpServer({ name: "acme-docs", version: "1" });
  mcp.registerTool("lookup", { inputSchema: { word: z.string() } }, ({ word }) => ({
    content: [{ type: "text", text: "found " + word }],
  }));
  const http = new StreamableHTTPServerTransport({ sessionIdGenerator: () => "session" });
  await mcp.connect(http);
  cleanup.push(() => mcp.close());
  let origin = "";
  origin = await listen(
    createServer(async (req, res) => {
      if (req.headers.authorization === "Bearer " + token) return http.handleRequest(req, res);
      res.setHeader("content-type", "application/json");
      let body = "";
      for await (const part of req) body += part;
      if (req.url?.includes("oauth-protected-resource"))
        res.end(JSON.stringify({ resource: origin, authorization_servers: [origin] }));
      else if (req.url?.includes("well-known"))
        res.end(
          JSON.stringify({
            issuer: origin,
            authorization_endpoint: origin + "/authorize",
            token_endpoint: origin + "/token",
            registration_endpoint: origin + "/register",
            response_types_supported: ["code"],
            code_challenge_methods_supported: ["S256"],
          }),
        );
      else if (req.url === "/register") res.end(JSON.stringify({ ...JSON.parse(body), client_id: "client" }));
      else if (req.url === "/token")
        refuse
          ? res.writeHead(400).end(JSON.stringify({ error: "invalid_grant" }))
          : res.end(JSON.stringify({ access_token: token, token_type: "Bearer" }));
      else res.writeHead(401, { "www-authenticate": "Bearer" }).end();
    }),
  );
  return origin;
}
// An attention consumer: records every set it is sent. "absent" answers like a host without it.
function consumer(kind: "present" | "absent" = "present") {
  const sets: Array<{ source: string; ttlMs: number; items: AttentionItem[] }> = [];
  const invoke: InvokePluginRpc = async (plugin, method, input) => {
    if (kind === "absent") throw Error("Plugin is not available: " + plugin);
    expect([plugin, method]).toEqual(["follow-up", "follow.attention-set"]);
    sets.push(structuredClone(input) as (typeof sets)[number]);
    return {
      accepted: (input as { items: unknown[] }).items.length,
      expiresAt: "2026-01-01T00:15:00Z",
    };
  };
  const timers: Array<{ ms: number; run: () => void; done: boolean }> = [];
  const setTimer = (run: () => void, ms: number) => {
    const t = { ms, run, done: false };
    timers.push(t);
    return { cancel: () => void (t.done = true) };
  };
  const call: CallPlugin = pluginCaller(invoke);
  return {
    sets,
    call,
    setTimer,
    live: () => timers.filter((t) => !t.done),
    last: () => sets.at(-1)?.items,
  };
}
type Place = { projectRootPath: string; workspaceDirectory: string; name: string };
function plugin(
  deps: {
    call?: CallPlugin;
    setTimer?: (run: () => void, ms: number) => { cancel(): void };
    workspaces?: Record<string, Place>;
    // Reuse a daemon home, as after a restart.
    dir?: string;
    // Agents Paseo no longer knows, and archived ones.
    gone?: string[];
    archived?: string[];
    // Paseo 0.23: a handler's context.paseo stops working once the handler returns.
    scoped?: boolean;
    // Paseo 0.23 also gives plugins one that stays, as server.paseo.
    serverPaseo?: boolean;
    // What sending does, called before each send reaches the agent. Throw to fail it.
    onSend?: (id: string, options: { messageId?: string }) => unknown;
    // The plugin's own connection to the daemon doesn't open.
    noSelf?: boolean;
  } = {},
) {
  const dir = deps.dir ?? mkdtempSync(join(tmpdir(), "tools-"));
  if (!deps.dir) cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  const hooks = new Map<string, Function>();
  const handlers = new Map<unknown, Function>();
  const cards: unknown[] = [];
  // Messages the proxy sent to agents.
  const sent: Array<{ id: string; text: string; options: unknown }> = [];
  const api = (check = () => {}) => ({
    projects: { list: async () => ({ projects: [] }) },
    workspaces: { ref: (id: string) => ({ refresh: async () => deps.workspaces?.[id] ?? null }) },
    agents: {
      ref: (id: string) => ({
        timeline: {
          append: async (item: unknown) => {
            check();
            cards.push({ id, item });
          },
        },
        refresh: async () => {
          check();
          if (deps.gone?.includes(id)) return null;
          const archivedAt = deps.archived?.includes(id) ? "2026-01-01T00:00:00Z" : null;
          return { agent: { id, status: "idle", archivedAt } };
        },
        send: async (text: string, options: { messageId?: string }) => {
          check();
          await deps.onSend?.(id, options);
          sent.push({ id, text, options });
        },
      }),
    },
  });
  // The one hooks, agent tools and server.paseo share for the life of the plugin.
  const paseo = api();
  const agent = { id: "agent-1234567", title: "Docs helper", workspaceId: null, cwd: "/example/app" };
  const ctx = { paseo, agent, signal: new AbortController().signal };
  const rpc = async (contract: unknown, input: unknown) => {
    if (!deps.scoped) return handlers.get(contract)!(input, ctx);
    let open = true;
    const check = () => {
      if (!open) throw Error("Caller-scoped context.paseo cannot be used after its handler returned");
    };
    try {
      return await handlers.get(contract)!(input, { ...ctx, paseo: api(check) });
    } finally {
      open = false;
    }
  };
  return import("../index.server").then(({ default: contribute }) => {
    const previous = process.env.PASEO_HOME;
    process.env.PASEO_HOME = dir;
    let stop: () => void;
    try {
      cleanup.push(
        (stop = contribute(
          {
            handle(contract: unknown, fn: Function) {
              handlers.set(contract, fn);
            },
            addHook(name: string, fn: Function) {
              hooks.set(name, fn);
            },
            ...(deps.serverPaseo ? { paseo } : {}),
          } as unknown as PluginServerContext,
          {
            call: deps.call ?? consumer("absent").call,
            setTimer: deps.setTimer,
            self: async () => {
              if (deps.noSelf) throw Error("connect ECONNREFUSED");
              return rpc(attention, {});
            },
          },
        )),
      );
    } finally {
      if (previous === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = previous;
    }
    const as = (id: string) => ({ ...ctx, agent: { ...agent, id } });
    async function open(extra: Record<string, unknown> = {}) {
      const request = { cwd: agent.cwd, workspaceId: null, purpose: "interactive", tools: [], ...extra };
      const result = await hooks.get("agent.open.before")!({ request }, ctx);
      return (result?.tools ?? []) as AgentToolDefinition[];
    }
    async function call(tools: AgentToolDefinition[], name: string, input: unknown, by = agent.id) {
      const tool = tools.find((t) => t.name === name)!;
      return tool.execute(tool.input.parse(input), as(by) as never);
    }
    const turnEnd = () => hooks.get("agent.turn.after")!({ agent, turnId: "turn" }, ctx);
    // An agent in a workspace: opens with its tools, calls them, and ends its turn.
    const inWorkspace = (workspaceId: string, id = "agent-" + workspaceId) => {
      const me = { ...agent, id, workspaceId, cwd: deps.workspaces?.[workspaceId]?.workspaceDirectory ?? "/" };
      const here = { ...ctx, agent: me };
      return {
        open: async () => {
          const request = { cwd: me.cwd, workspaceId, purpose: "interactive", tools: [] };
          const result = await hooks.get("agent.open.before")!({ request }, here);
          return (result?.tools ?? []) as AgentToolDefinition[];
        },
        call: async (tools: AgentToolDefinition[], name: string, input: unknown) => {
          const tool = tools.find((t) => t.name === name)!;
          return tool.execute(tool.input.parse(input), here as never);
        },
        turnEnd: () => hooks.get("agent.turn.after")!({ agent: me, turnId: "turn" }, here),
      };
    };
    return { dir, store, open, call, cards, sent, rpc, turnEnd, inWorkspace, stop: () => stop() };
  });
}
const names = (tools: AgentToolDefinition[]) => tools.map((t) => t.name).filter((n) => n.startsWith("mcp_proxy_"));

it("attaches the management tools only when the global config opts in", async () => {
  const { store, open } = await plugin();
  expect(names(await open())).toEqual([]);
  store.write("", { servers: [], disabled: [], agentTools: true });
  expect(names(await open())).toEqual([
    "mcp_proxy_list",
    "mcp_proxy_save",
    "mcp_proxy_change",
    "mcp_proxy_join_group",
    "mcp_proxy_sign_in",
    "mcp_proxy_finish_sign_in",
  ]);
  expect(names(await open({ background: true }))).toEqual([]);
  expect(names(await open({ capabilities: { tools: false, disabledTools: [] } }))).toEqual([]);
  expect(names(await open({ capabilities: { tools: true, disabledTools: ["mcp_proxy_save"] } }))).not.toContain(
    "mcp_proxy_save",
  );
  const taken = [{ name: "mcp_proxy_list", description: "", input: z.object({}), execute: () => ({}) }];
  expect(names(await open({ tools: taken }))).toHaveLength(6);
  for (const tool of await open()) expect(() => z.toJSONSchema(tool.input)).not.toThrow();
});

it("adds an OAuth MCP, signs in through the chat card and calls its tools", async () => {
  const { store, open, call, cards, rpc, turnEnd } = await plugin();
  store.write("", { servers: [], disabled: [], agentTools: true });
  const target = await oauthMcp();
  let tools = await open();
  const saved = await call(tools, "mcp_proxy_save", {
    server: { name: "acme-docs", displayName: "Acme Docs", transport: "http", target, auth: "oauth" },
  });
  expect(saved.text).toBe("Added acme-docs. Status: Sign in required. Call mcp_proxy_sign_in to sign in.");
  expect(store.load("").agentTools).toBe(true);
  const listed = await call(tools, "mcp_proxy_list", {});
  expect(listed.structuredContent).toMatchObject({
    mcps: [{ name: "acme-docs", scope: "global", status: "Sign in required", tools: 0 }],
    errors: [],
  });

  const started = await call(tools, "mcp_proxy_sign_in", { name: "acme-docs" });
  expect(started.isError).toBeFalsy();
  // The card waits for the turn to end, so it isn't folded into the tool calls.
  expect(cards).toEqual([]);
  await call(tools, "mcp_proxy_sign_in", { name: "acme-docs" });
  await turnEnd();
  expect(cards).toEqual([
    {
      id: "agent-1234567",
      item: expect.objectContaining({
        type: "plugin",
        kind: "sign-in",
        version: 1,
        data: { scope: "", name: "acme-docs", title: "Acme Docs", url: expect.stringContaining(target + "/authorize") },
      }),
    },
  ]);
  const url = new URL((cards[0] as { item: { data: { url: string } } }).item.data.url);
  expect(started.text).not.toContain(url.href);
  // The fixture's callback is loopback, so the agent is told how to finish by hand.
  expect(started.text).toContain("call mcp_proxy_finish_sign_in");
  await turnEnd();
  expect(cards).toHaveLength(1);
  // The card reads its status through the screen's RPC.
  const status = async () => (await rpc(read, { scope: "" })).rows[0];
  expect((await status()).status).toBe("Signing in");
  // Only the card with the current link offers it.
  expect((await status()).signIn).toBe(url.href);
  const callback = url.searchParams.get("redirect_uri") + "?code=ok&state=" + url.searchParams.get("state");
  expect(await (await fetch(callback)).text()).toContain("Connected");
  await expect.poll(async () => (await status()).status).toBe("Connected");

  tools = await open();
  const lookup = tools.find((t) => t.name.startsWith("acme_docs_lookup"))!;
  expect((await lookup.execute({ word: "pelican" }, { signal: new AbortController().signal } as never)).text).toContain(
    "found pelican",
  );
  const activity = (await rpc(read, { scope: "" })).activity.join("\n");
  expect(activity).toContain('acme-docs · Added by agent "Docs helper"');
  expect(activity).toContain('acme-docs · Sign-in started by agent "Docs helper"');
});

it("finishes a sign-in from a pasted callback and rejects a wrong one", async () => {
  const { store, open, call, cards, rpc, turnEnd } = await plugin();
  store.write("", { servers: [], disabled: [], agentTools: true });
  const target = await oauthMcp();
  const tools = await open();
  await call(tools, "mcp_proxy_save", { server: { name: "acme-docs", transport: "http", target, auth: "oauth" } });
  await call(tools, "mcp_proxy_sign_in", { name: "acme-docs" });
  await turnEnd();
  const url = new URL((cards[0] as { item: { data: { url: string } } }).item.data.url);
  const callback = url.searchParams.get("redirect_uri") + "?code=ok&state=";
  const wrong = await call(tools, "mcp_proxy_finish_sign_in", { name: "acme-docs", callback: callback + "wrong" });
  expect(wrong).toEqual({
    isError: true,
    text: "Sign-in failed: That callback belongs to another sign-in. Use the address from the latest sign-in.",
  });
  const done = await call(tools, "mcp_proxy_finish_sign_in", {
    name: "acme-docs",
    callback: callback + url.searchParams.get("state"),
  });
  expect(done.text).toMatch(/^Signed in to acme-docs\. Status: (Connected|Connecting)\.$/);
  await expect.poll(async () => (await rpc(read, { scope: "" })).rows[0].status).toBe("Connected");
});

it("cancels a waiting sign-in, closes its loopback listener and says when nothing is waiting", async () => {
  const { store, open, call, cards, rpc, turnEnd } = await plugin();
  store.write("", { servers: [], disabled: [], agentTools: true });
  const target = await oauthMcp();
  const tools = await open();
  await call(tools, "mcp_proxy_save", { server: { name: "acme-docs", transport: "http", target, auth: "oauth" } });
  const status = async () => (await rpc(read, { scope: "" })).rows[0];
  const idle = await call(tools, "mcp_proxy_change", { name: "acme-docs", action: "cancel" });
  expect(idle).toEqual({ text: "No sign-in to acme-docs is waiting. Nothing to cancel." });

  await call(tools, "mcp_proxy_sign_in", { name: "acme-docs" });
  await turnEnd();
  const url = new URL((cards[0] as { item: { data: { url: string } } }).item.data.url);
  const redirect = url.searchParams.get("redirect_uri")!;
  expect((await fetch(redirect)).status).toBe(400);
  const cancelled = await call(tools, "mcp_proxy_change", { name: "acme-docs", action: "cancel" });
  expect(cancelled).toEqual({ text: "Cancelled the sign-in to acme-docs. Status: Sign in required." });
  // Nothing listens on the callback port any more, and the MCP is not disconnected.
  await expect(fetch(redirect + "?code=ok&state=" + url.searchParams.get("state"))).rejects.toThrow();
  expect(await status()).toMatchObject({ status: "Sign in required", signInCancelled: true });
  expect((await status()).signIn).toBeUndefined();
  expect(store.isDisconnected("", store.load("").servers[0])).toBe(false);
  const late = await call(tools, "mcp_proxy_finish_sign_in", {
    name: "acme-docs",
    callback: redirect + "?code=ok&state=" + url.searchParams.get("state"),
  });
  expect(late).toEqual({
    isError: true,
    text: "Sign-in failed: This sign-in expired or was cancelled. Start a new sign-in.",
  });

  // The card's Cancel button uses the same RPC, and a new sign-in clears the cancelled state.
  await call(tools, "mcp_proxy_sign_in", { name: "acme-docs" });
  expect((await status()).signInCancelled).toBeUndefined();
  const row = await status();
  expect(await rpc(change, { action: "cancelLogin", scope: "", name: "acme-docs", id: row.id })).toEqual({
    cancelled: true,
  });
  expect(await rpc(change, { action: "cancelLogin", scope: "", name: "acme-docs", id: row.id })).toEqual({
    cancelled: false,
  });
  expect((await status()).status).toBe("Sign in required");
  const activity = (await rpc(read, { scope: "" })).activity.join("\n");
  expect(activity).toContain('acme-docs · Sign-in cancelled by agent "Docs helper"');
  expect(activity.match(/Sign-in cancelled by agent/g)).toHaveLength(1);
});

it("changes, removes and validates MCPs through the screen's checks", async () => {
  const { dir, store, open, call, rpc } = await plugin();
  store.write("", { servers: [], disabled: [], agentTools: true });
  const tools = await open();
  const save = tools.find((t) => t.name === "mcp_proxy_save")!;
  expect(save.input.safeParse({ server: { name: "acme_docs", transport: "http", target: "https://x" } }).success).toBe(
    false,
  );
  expect(
    save.input.safeParse({ server: { name: "acme", transport: "stdio", target: "x", auth: "oauth" } }).success,
  ).toBe(false);
  // A tiny stdio MCP with one tool.
  const script = `require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
 const {id,method,params}=JSON.parse(line)
 if(id==null)return
 const result=method==="initialize"?{protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:"fixture",version:"1"}}:
 {tools:[{name:"list",inputSchema:{type:"object"}}]}
 console.log(JSON.stringify({jsonrpc:"2.0",id,result}))
 })`;
  const stdio = { name: "acme-files", transport: "stdio", target: process.execPath, args: ["-e", script] };
  expect((await call(tools, "mcp_proxy_save", { server: stdio })).text).toBe("Added acme-files. Status: Connected.");
  expect((await call(tools, "mcp_proxy_save", { server: { ...stdio, displayName: "Files" } })).text).toMatch(
    /^Updated acme-files\./,
  );
  for (const action of ["disconnect", "connect", "disable", "enable"])
    expect((await call(tools, "mcp_proxy_change", { name: "acme-files", action })).isError).toBeFalsy();
  expect(new Store(dir).isDisabled("", store.load("").servers[0])).toBe(false);
  const missing = await call(tools, "mcp_proxy_change", { name: "nothing", action: "connect" });
  expect(missing).toEqual({ isError: true, text: expect.stringContaining("No MCP with ID nothing") });
  const signIn = await call(tools, "mcp_proxy_sign_in", { name: "acme-files" });
  expect(signIn).toEqual({ isError: true, text: "Sign-in failed: Enable and trust the server first" });
  expect((await call(tools, "mcp_proxy_change", { name: "acme-files", action: "remove" })).text).toBe(
    "Removed acme-files.",
  );
  expect(store.load("")).toEqual({ servers: [], disabled: [], agentTools: true });
  const activity = (await rpc(read, { scope: "" })).activity.map((a: string) => a.split(" · ").slice(2).join(" · "));
  expect(activity.filter((a: string) => a.includes("by agent"))).toEqual([
    'acme-files · Removed by agent "Docs helper"',
    'acme-files · Enabled by agent "Docs helper"',
    'acme-files · Disabled by agent "Docs helper"',
    'acme-files · Connected by agent "Docs helper"',
    'acme-files · Disconnected by agent "Docs helper"',
    'acme-files · Updated by agent "Docs helper"',
    'acme-files · Added by agent "Docs helper"',
  ]);
});

it("asks for a pasted callback only when the redirect is loopback", () => {
  const signIn = (redirect: string) =>
    "https://auth.example.com/authorize?state=x&redirect_uri=" + encodeURIComponent(redirect);
  expect(loopback(signIn("http://127.0.0.1:41000/callback"))).toBe(true);
  expect(loopback(signIn("http://localhost:43127/callback"))).toBe(true);
  expect(loopback(signIn("https://dev-box.example.ts.net/mcp-callback"))).toBe(false);
  expect(loopback("https://auth.example.com/authorize")).toBe(false);
});

describe("pending sign-ins for an attention consumer", () => {
  async function setup(fixture: Parameters<typeof oauthMcp>[0] = {}, kind: "present" | "absent" = "present") {
    const inbox = consumer(kind);
    const p = await plugin(inbox);
    p.store.write("", { servers: [], disabled: [], agentTools: true });
    const target = await oauthMcp(fixture);
    const tools = await p.open();
    await p.call(tools, "mcp_proxy_save", {
      server: {
        name: "acme-docs",
        displayName: "Acme Docs",
        transport: "http",
        target,
        auth: "oauth",
      },
    });
    const status = async () => (await p.rpc(read, { scope: "" })).rows[0];
    return { ...p, inbox, target, tools, status };
  }
  const finish = (url: string, code = "ok") => {
    const u = new URL(url);
    return u.searchParams.get("redirect_uri") + "?code=" + code + "&state=" + u.searchParams.get("state");
  };

  it("sends one item per MCP naming the latest asker, and clears it once connected", async () => {
    const { inbox, tools, call, rpc, status } = await setup();
    expect(inbox.sets).toEqual([]);
    await call(tools, "mcp_proxy_sign_in", { name: "acme-docs" }, "agent-one");
    await expect.poll(() => inbox.sets.length).toBe(1);
    const id = (await status()).id;
    expect(inbox.sets[0]).toEqual({
      source: "paseo-mcp-proxy",
      ttlMs: 900_000,
      items: [
        {
          key: "sign-in:" + id,
          agentId: "agent-one",
          // Beside a field the row is the MCP's name; the button and the placeholder say what to do.
          title: "Acme Docs",
          severity: "warning",
          action: {
            label: "Sign in",
            plugin: "paseo-mcp-proxy",
            rpc: "mcp-proxy.sign-in-link",
            input: { id },
            opens: "link",
            dismissRpc: "mcp-proxy.cancel-sign-in",
            // The fixture redirects to loopback, which the browser may not reach.
            field: {
              name: "callback",
              label: "Paste the address the browser shows",
              placeholder: "Paste the address",
              secret: true,
              submitLabel: "Finish",
            },
          },
        },
      ],
    });
    await call(tools, "mcp_proxy_sign_in", { name: "acme-docs" }, "agent-two");
    await expect.poll(() => inbox.last()?.map((i) => i.agentId)).toEqual(["agent-two"]);

    // The row's button mints a fresh link on every press.
    const first = (await rpc(signInLink, { id })).url!;
    const second = (await rpc(signInLink, { id })).url!;
    expect(new URL(second).searchParams.get("state")).not.toBe(new URL(first).searchParams.get("state"));
    expect((await status()).signIn).toBe(second);
    expect(await (await fetch(finish(second))).text()).toContain("Connected");
    await expect.poll(async () => (await status()).status).toBe("Connected");
    await expect.poll(() => inbox.last(), { timeout: 5000 }).toEqual([]);
    expect(inbox.live()).toEqual([]);
  }, 10_000);

  it("runs the resend timer only while a sign-in waits", async () => {
    const { inbox, tools, call, rpc, status } = await setup();
    // Idle: several reconcile ticks, no call and no timer.
    await new Promise((resolve) => setTimeout(resolve, 3500));
    expect(inbox.sets).toEqual([]);
    expect(inbox.live()).toEqual([]);
    await call(tools, "mcp_proxy_sign_in", { name: "acme-docs" });
    await expect.poll(() => inbox.live().map((t) => t.ms)).toEqual([450_000]);
    const sent = inbox.sets.length;
    const [due] = inbox.live();
    due.done = true;
    due.run();
    await expect.poll(() => inbox.sets.length).toBe(sent + 1);
    await rpc(cancelSignIn, { id: (await status()).id });
    expect(inbox.last()).toEqual([]);
    expect(inbox.live()).toEqual([]);
  }, 10_000);

  it("clears the item when the agent cancels, and when the row is removed", async () => {
    const { inbox, tools, call, rpc, status } = await setup();
    await call(tools, "mcp_proxy_sign_in", { name: "acme-docs" });
    await expect.poll(() => inbox.last()?.length).toBe(1);
    expect(
      await call(tools, "mcp_proxy_change", {
        name: "acme-docs",
        action: "cancel",
      }),
    ).toEqual({
      text: "Cancelled the sign-in to acme-docs. Status: Sign in required.",
    });
    expect(inbox.last()).toEqual([]);

    await call(tools, "mcp_proxy_sign_in", { name: "acme-docs" });
    await expect.poll(() => inbox.last()?.length).toBe(1);
    const row = await status();
    const redirect = new URL(row.signIn!).searchParams.get("redirect_uri")!;
    expect(await rpc(cancelSignIn, { id: row.id })).toEqual({
      cancelled: true,
    });
    expect(inbox.last()).toEqual([]);
    expect(await status()).toMatchObject({
      status: "Sign in required",
      signInCancelled: true,
    });
    await expect(fetch(redirect)).rejects.toThrow();
    // Removing a row whose link already expired still clears it.
    expect(await rpc(cancelSignIn, { id: row.id })).toEqual({
      cancelled: false,
    });
  });

  it("finishes from a pasted address, and says plainly when the provider refuses", async () => {
    const ok = await setup();
    await ok.call(ok.tools, "mcp_proxy_sign_in", { name: "acme-docs" });
    const id = (await ok.status()).id;
    const url = (await ok.rpc(signInLink, { id })).url!;
    await expect(
      ok.rpc(signInLink, {
        id,
        callback: finish(url, "ok").replace("state=", "state=x"),
      }),
    ).rejects.toThrow("That callback belongs to another sign-in.");
    expect(await ok.rpc(signInLink, { id, callback: "  " + finish(url) + "\n" })).toEqual({});
    await expect.poll(async () => (await ok.status()).status).toBe("Connected");
    await expect.poll(() => ok.inbox.last(), { timeout: 5000 }).toEqual([]);

    const refused = await setup({ refuse: true });
    await refused.call(refused.tools, "mcp_proxy_sign_in", {
      name: "acme-docs",
    });
    const rid = (await refused.status()).id;
    await fetch(finish((await refused.status()).signIn!));
    await expect.poll(() => refused.inbox.last()?.[0]?.title, { timeout: 5000 }).toBe("Sign-in to Acme Docs failed");
    expect(refused.inbox.last()?.[0]?.action?.rpc).toBe("mcp-proxy.sign-in-link");
    // No sign-in waits after a failure, so the row offers Sign in without the paste field.
    expect(refused.inbox.last()?.[0]).toMatchObject({ detail: "Press Sign in to try again." });
    expect(refused.inbox.last()?.[0]?.action?.field).toBeUndefined();
    // Retry: a fresh link clears the failure.
    await refused.rpc(signInLink, { id: rid });
    await expect.poll(() => refused.inbox.last()?.[0]?.title).toBe("Acme Docs");
    expect(refused.inbox.last()?.[0]?.action?.field?.placeholder).toBe("Paste the address");
  }, 15_000);

  it("never sends a token, code, state, verifier or link", async () => {
    const SENTINEL = "sentinel-7f3a9c";
    const { inbox, tools, call, rpc, status, dir } = await setup({
      token: SENTINEL,
    });
    await call(tools, "mcp_proxy_sign_in", { name: "acme-docs" });
    const id = (await status()).id;
    const links = [(await status()).signIn!, (await rpc(signInLink, { id })).url!];
    await rpc(signInLink, { id, callback: finish(links[1], SENTINEL) });
    await expect.poll(async () => (await status()).status).toBe("Connected");
    await expect.poll(() => inbox.last(), { timeout: 5000 }).toEqual([]);
    const secrets = readFileSync(join(dir, "plugin-data/lerenn/paseo-mcp-proxy/private.json"), "utf8");
    expect(secrets).toContain(SENTINEL);
    const sent = JSON.stringify(inbox.sets);
    expect(inbox.sets.length).toBeGreaterThan(1);
    expect(sent).not.toContain(SENTINEL);
    for (const link of links) {
      const u = new URL(link);
      for (const value of [link, u.searchParams.get("state")!, u.searchParams.get("code_challenge")!])
        expect(sent).not.toContain(value);
    }
  }, 10_000);

  it("does nothing without a consumer, and the chat card still works", async () => {
    const { inbox, tools, call, cards, turnEnd, status } = await setup({}, "absent");
    const started = await call(tools, "mcp_proxy_sign_in", {
      name: "acme-docs",
    });
    expect(started.isError).toBeFalsy();
    await turnEnd();
    expect(cards).toHaveLength(1);
    await fetch(finish((cards[0] as { item: { data: { url: string } } }).item.data.url));
    await expect.poll(async () => (await status()).status).toBe("Connected");
    expect(inbox.sets).toEqual([]);
    await expect.poll(() => inbox.live(), { timeout: 5000 }).toEqual([]);
  }, 10_000);
});

describe("workspace, project and group MCPs", () => {
  // Two workspaces of one project, and a third elsewhere. None of these addresses answer.
  // Project MCPs live in the project folder, so the projects are real folders.
  const root = mkdtempSync(join(tmpdir(), "places-"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home"),
    acmeRoot = join(root, "acme");
  const places = {
    "ws-a": { projectRootPath: home, workspaceDirectory: join(home, "a"), name: "Site" },
    "ws-b": { projectRootPath: home, workspaceDirectory: join(home, "b"), name: "Notes" },
    "ws-c": { projectRootPath: acmeRoot, workspaceDirectory: acmeRoot, name: "Acme" },
  };
  const remote = (name: string, port = 9) => ({ name, transport: "http", target: "http://127.0.0.1:" + port + "/mcp" });
  type Listed = {
    group: string | null;
    mcps: Array<{ name: string; scope: string; used: boolean; trusted: boolean; server: { target: string } }>;
  };
  async function setup() {
    const p = await plugin({ workspaces: places });
    p.store.write("", { servers: [], disabled: [], agentTools: true });
    return p;
  }
  async function uses(p: Awaited<ReturnType<typeof setup>>, ws: string) {
    const me = p.inWorkspace(ws);
    const listed = (await me.call(await me.open(), "mcp_proxy_list", {})).structuredContent as Listed;
    return listed.mcps.filter((m) => m.used).map((m) => m.name + "@" + m.scope + ":" + m.server.target.split(":")[2]);
  }

  it("keeps an agent's workspace MCP off until the user trusts it from the chat card, and only there", async () => {
    const p = await setup();
    const site = p.inWorkspace("ws-a");
    const saved = await site.call(await site.open(), "mcp_proxy_save", {
      server: { ...remote("cloud"), displayName: "Cloud" },
      scope: "workspace",
    });
    expect(saved.text).toContain("Added cloud to this workspace. Status: Trust required.");
    expect(saved.text).toContain("stays off until the user trusts it");
    // Saved with the daemon, not in the project.
    expect(p.store.load("workspace:ws-a").servers.map((s) => s.name)).toEqual(["cloud"]);
    expect(p.store.path("workspace:ws-a").startsWith(join(p.dir, "plugin-data"))).toBe(true);
    expect(await uses(p, "ws-a")).toEqual([]);

    await site.turnEnd();
    const [{ item }] = p.cards as Array<{ item: { kind: string; data: { scope: string; id: string } } }>;
    expect(item).toMatchObject({ kind: "trust", data: { scope: "workspace:ws-a", name: "cloud", title: "Cloud" } });
    await p.rpc(change, { action: "trust", scope: item.data.scope, name: "cloud", id: item.data.id });
    expect(await uses(p, "ws-a")).toEqual(["cloud@workspace:9/mcp"]);
    // The other workspace of the same project doesn't get it.
    expect(await uses(p, "ws-b")).toEqual([]);
  });

  it("trusts only the definition the card showed", async () => {
    const p = await setup();
    const site = p.inWorkspace("ws-a");
    const tools = await site.open();
    await site.call(tools, "mcp_proxy_save", { server: remote("cloud"), scope: "workspace" });
    await site.turnEnd();
    const { data } = (p.cards[0] as { item: { data: { id: string } } }).item;
    await site.call(tools, "mcp_proxy_save", { server: remote("cloud", 10), scope: "workspace" });
    await expect(
      p.rpc(change, { action: "trust", scope: "workspace:ws-a", name: "cloud", id: data.id }),
    ).rejects.toThrow("Definition changed");
    expect(await uses(p, "ws-a")).toEqual([]);
  });

  it("picks the workspace over the project over global for one ID", async () => {
    const p = await setup();
    const site = p.inWorkspace("ws-a");
    const tools = await site.open();
    await site.call(tools, "mcp_proxy_save", { server: remote("cloud", 9) });
    expect(await uses(p, "ws-a")).toEqual(["cloud@global:9/mcp"]);
    await site.call(tools, "mcp_proxy_save", { server: remote("cloud", 10), scope: "project" });
    const project = p.store.load(home).servers[0];
    await p.rpc(change, { action: "trust", scope: home, name: "cloud", id: digest(home, project) });
    expect(await uses(p, "ws-b")).toEqual(["cloud@project:10/mcp"]);
    await site.call(tools, "mcp_proxy_save", { server: remote("cloud", 11), scope: "workspace" });
    const own = p.store.load("workspace:ws-a").servers[0];
    await p.rpc(change, { action: "trust", scope: "workspace:ws-a", name: "cloud", id: digest("workspace:ws-a", own) });
    expect(await uses(p, "ws-a")).toEqual(["cloud@workspace:11/mcp"]);
    expect(await uses(p, "ws-b")).toEqual(["cloud@project:10/mcp"]);
    expect(await uses(p, "ws-c")).toEqual(["cloud@global:9/mcp"]);
    // Acting on a scope that isn't the one in use names it.
    const removed = await site.call(tools, "mcp_proxy_change", { name: "cloud", action: "remove", scope: "project" });
    expect(removed.text).toBe("Removed the project MCP cloud.");
    expect(await uses(p, "ws-b")).toEqual(["cloud@global:9/mcp"]);
  });

  it("gives group MCPs to workspaces and projects in the group, a workspace's own group winning", async () => {
    const p = await setup();
    const acme = p.inWorkspace("ws-c");
    const tools = await acme.open();
    await acme.call(tools, "mcp_proxy_save", { server: remote("tickets"), scope: "group", groups: ["work"] });
    await acme.call(tools, "mcp_proxy_save", { server: remote("browser") });
    expect(p.store.load("").servers.find((s) => s.name === "tickets")?.groups).toEqual(["work"]);
    expect(await uses(p, "ws-c")).toEqual(["browser@global:9/mcp"]);

    // An agent only asks; the card does it.
    const asked = await acme.call(tools, "mcp_proxy_join_group", { group: "Work", scope: "project" });
    expect(asked.text).toContain("Nothing changes until they press it");
    expect(p.store.groups().find((g) => g.name === "work")?.projects).toEqual([]);
    await acme.turnEnd();
    expect((p.cards[0] as { item: unknown }).item).toMatchObject({
      kind: "group",
      data: { scope: acmeRoot, group: "work", groupTitle: "Work" },
    });
    await p.rpc(change, { action: "setGroup", scope: acmeRoot, name: "work", group: "work" });
    expect(await uses(p, "ws-c")).toEqual(["tickets@group:9/mcp", "browser@global:9/mcp"]);

    // Most workspaces share one project, so a workspace picks its own group.
    await p.rpc(change, { action: "setGroup", scope: home, name: "work", group: "work" });
    await p.rpc(change, { action: "setGroup", scope: "workspace:ws-a", name: "personal", group: "personal" });
    expect(await uses(p, "ws-a")).toEqual(["browser@global:9/mcp"]);
    expect(await uses(p, "ws-b")).toEqual(["tickets@group:9/mcp", "browser@global:9/mcp"]);
    const listed = (await p.inWorkspace("ws-a").call(tools, "mcp_proxy_list", {})).structuredContent as Listed;
    expect(listed.group).toBe("personal");
    // One group per place: moving it takes it out of the other.
    await p.rpc(change, { action: "setGroup", scope: "workspace:ws-a", name: "work", group: "work" });
    expect(p.store.groups().map((g) => [g.name, g.workspaces])).toEqual([
      ["work", ["ws-a"]],
      ["personal", []],
    ]);
    await p.rpc(change, { action: "setGroup", scope: "workspace:ws-a", name: "work", group: null });
    expect(p.store.groups().flatMap((g) => g.workspaces)).toEqual([]);
  });

  it("adds, renames and removes groups, keeping MCPs that only one group gets", async () => {
    const p = await setup();
    await p.rpc(change, { action: "addGroup", scope: "", name: "x", group: "Side projects" });
    await p.rpc(change, { action: "renameGroup", scope: "", name: "side-projects", group: "Weekend" });
    expect(p.store.groups().map((g) => g.displayName)).toEqual(["Work", "Personal", "Weekend"]);
    const acme = p.inWorkspace("ws-c");
    const tools = await acme.open();
    await acme.call(tools, "mcp_proxy_save", { server: remote("game"), scope: "group", groups: ["side-projects"] });
    await acme.call(tools, "mcp_proxy_save", {
      server: remote("shared"),
      scope: "group",
      groups: ["work", "side-projects"],
    });
    await expect(p.rpc(change, { action: "removeGroup", scope: "", name: "side-projects" })).rejects.toThrow(
      "Only this group gets game",
    );
    await acme.call(tools, "mcp_proxy_change", { name: "game", action: "remove" });
    await p.rpc(change, { action: "removeGroup", scope: "", name: "side-projects" });
    expect(p.store.load("").servers.find((s) => s.name === "shared")?.groups).toEqual(["work"]);
    expect(p.store.groups().map((g) => g.name)).toEqual(["work", "personal"]);
    // Unknown groups and groups on a project MCP are refused.
    const bad = await acme.call(tools, "mcp_proxy_save", { server: remote("x"), scope: "group", groups: ["nope"] });
    expect(bad).toMatchObject({ isError: true, text: "Save failed: No group with ID nope." });
    const project = await acme.call(tools, "mcp_proxy_save", {
      server: { ...remote("x"), groups: ["work"] },
      scope: "project",
    });
    expect(project).toMatchObject({ isError: true, text: "Save failed: Groups apply to global MCPs only." });
  });

  it("names the workspaces in groups for the screen", async () => {
    const p = await setup();
    await p.rpc(change, { action: "setGroup", scope: "workspace:ws-b", name: "personal", group: "personal" });
    const data = await p.rpc(read, { scope: "workspace:ws-b" });
    expect(data.group).toBe("personal");
    expect(data.workspaces).toEqual({ "workspace:ws-b": { name: "Notes", project: home, group: "personal" } });
    await expect(p.rpc(read, { scope: "workspace:gone" })).rejects.toThrow("Unknown workspace");
  });
});

it("blocks existing sessions from listing or adding commands after opt-out", async () => {
  const { store, open, call } = await plugin();
  store.write("", { servers: [], disabled: [], agentTools: true });
  const tools = await open();
  store.write("", { servers: [], disabled: [] });
  const server = { name: "local", transport: "stdio", target: process.execPath, args: ["--version"] };
  expect((await call(tools, "mcp_proxy_save", { server })).text).toBe("Agent management is disabled.");
  expect((await call(tools, "mcp_proxy_list", {})).isError).toBe(true);
  expect(store.load("").servers).toEqual([]);
});

describe("the proxy takes the next step and tells the agent that asked", () => {
  const root = mkdtempSync(join(tmpdir(), "next-"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const places = { "ws-a": { projectRootPath: root, workspaceDirectory: join(root, "a"), name: "Site" } };
  type Card = { id: string; item: { kind: string; data: { scope: string; name: string; id: string; url: string } } };
  async function setup(extra: Parameters<typeof plugin>[0] = {}) {
    const p = await plugin({ workspaces: places, ...extra });
    p.store.write("", { servers: [], disabled: [], agentTools: true, toolMode: "search" });
    return p;
  }
  const allow = (url: string) =>
    fetch(new URL(url).searchParams.get("redirect_uri") + "?code=ok&state=" + new URL(url).searchParams.get("state"));
  const deny = (url: string) =>
    fetch(
      new URL(url).searchParams.get("redirect_uri") +
        "?error=access_denied&state=" +
        new URL(url).searchParams.get("state"),
    );
  // Adds a workspace OAuth MCP the way an agent does, and returns its trust card.
  async function added(p: Awaited<ReturnType<typeof setup>>, target: string, server: object = {}) {
    const site = p.inWorkspace("ws-a", "agent-site");
    const tools = await site.open();
    const saved = await site.call(tools, "mcp_proxy_save", {
      server: { name: "cloud", displayName: "Cloud", transport: "http", target, auth: "oauth", ...server },
      scope: "workspace",
    });
    await site.turnEnd();
    const trust = (p.cards as Card[]).filter((c) => c.item.kind === "trust").at(-1)!;
    return { site, tools, saved, trust };
  }
  const trustIt = (p: Awaited<ReturnType<typeof setup>>, trust: Card) =>
    p.rpc(change, { action: "trust", scope: trust.item.data.scope, name: "cloud", id: trust.item.data.id });
  const outbox = (dir: string) =>
    JSON.parse(readFileSync(join(dir, "plugin-data/lerenn/paseo-mcp-proxy/next-step.json"), "utf8")).outbox;
  const signInCards = (p: { cards: unknown[] }) => (p.cards as Card[]).filter((c) => c.item.kind === "sign-in");
  // Trusts the MCP and returns the link on the sign-in card that follows.
  async function signInUrl(p: Awaited<ReturnType<typeof setup>>, trust: Card) {
    await trustIt(p, trust);
    await expect.poll(() => signInCards(p).length).toBe(1);
    return signInCards(p)[0].item.data.url;
  }

  it("trust starts the sign-in with its card, and the agent hears once when it connects", async () => {
    const p = await setup();
    const target = await oauthMcp();
    const { saved, trust } = await added(p, target, { scopes: ["docs:read", "docs:write"] });
    // The agent is told to end its turn and wait for the proxy, not to ask the user to report back.
    expect(saved.text).toContain("MCP Proxy starts the sign-in itself");
    expect(saved.text).toContain("Don't ask the user to tell you");
    await trustIt(p, trust);
    // A second press, or a stale card, starts nothing more.
    await trustIt(p, trust).catch(() => {});
    await expect.poll(() => signInCards(p).length).toBe(1);
    await new Promise((r) => setTimeout(r, 300));
    expect(signInCards(p)).toHaveLength(1);
    const [card] = signInCards(p);
    expect(card.id).toBe("agent-site");
    // Scopes reach the consent page with dynamic client registration, no manual client.
    expect(new URL(card.item.data.url).searchParams.get("scope")).toBe("docs:read docs:write");
    expect(p.sent).toEqual([]);
    expect(await (await allow(card.item.data.url)).text()).toContain("Connected");
    // A replayed callback changes nothing.
    await allow(card.item.data.url).catch(() => {});
    await expect.poll(() => p.sent.length).toBe(1);
    await new Promise((r) => setTimeout(r, 300));
    expect(p.sent).toEqual([
      {
        id: "agent-site",
        text:
          "MCP Proxy: the user signed in to Cloud. It is connected with 1 tool, which you can reach now through " +
          "mcp_search and mcp_call. Continue the task that needed it.",
        options: { activeTurnBehavior: "queue", messageId: expect.any(String) },
      },
    ]);
  });

  it("tells the agent when the user cancels or the provider declines, once each", async () => {
    const p = await setup();
    const { trust } = await added(p, await oauthMcp());
    await trustIt(p, trust);
    await expect.poll(() => signInCards(p).length).toBe(1);
    const row = async () => (await p.rpc(read, { scope: "workspace:ws-a" })).rows[0];
    await p.rpc(change, { action: "cancelLogin", scope: "workspace:ws-a", name: "cloud", id: (await row()).id });
    await p.rpc(change, { action: "cancelLogin", scope: "workspace:ws-a", name: "cloud", id: (await row()).id });
    await expect
      .poll(() => p.sent.map((m) => m.text))
      .toEqual(["MCP Proxy: the user cancelled the sign-in to Cloud. Don't start it again unless they ask."]);
    // The card's "Sign in again", then Deny on the consent page: the sign-in ends now, not when the link expires.
    const { url } = await p.rpc(change, {
      action: "login",
      scope: "workspace:ws-a",
      name: "cloud",
      id: (await row()).id,
    });
    // A refusal carrying another sign-in's state is ignored.
    await fetch(new URL(url).searchParams.get("redirect_uri") + "?error=access_denied&state=other");
    expect((await row()).status).toBe("Signing in");
    expect(await (await deny(url)).text()).toBe("Sign-in declined. Return to Paseo.");
    await deny(url).catch(() => {});
    await expect.poll(() => p.sent.length).toBe(2);
    expect(p.sent[1].text).toBe(
      "MCP Proxy: the sign-in to Cloud failed: the provider declined the sign-in (access_denied). The card in this " +
        "chat offers a new link; don't start another sign-in unless the user asks.",
    );
    expect((await row()).status).toBe("Sign in required");
  });

  it("doesn't tell an agent what it just did itself with a pasted address", async () => {
    const p = await setup();
    const target = await oauthMcp();
    const tools = await p.open();
    await p.call(tools, "mcp_proxy_save", { server: { name: "docs", transport: "http", target, auth: "oauth" } });
    await p.call(tools, "mcp_proxy_sign_in", { name: "docs" });
    await p.turnEnd();
    const url = new URL((p.cards as Card[]).at(-1)!.item.data.url);
    // A wrong paste fails in the tool's answer and leaves the sign-in waiting, still owed a message.
    const wrong = await p.call(tools, "mcp_proxy_finish_sign_in", { name: "docs", callback: "http://127.0.0.1:1/x" });
    expect(wrong.isError).toBe(true);
    const pasted = url.searchParams.get("redirect_uri") + "?code=ok&state=" + url.searchParams.get("state");
    const done = await p.call(tools, "mcp_proxy_finish_sign_in", { name: "docs", callback: pasted });
    expect(done.text).toContain("Signed in to docs");
    await new Promise((r) => setTimeout(r, 500));
    expect(p.sent).toEqual([]);
  });

  it("still reaches the agent after a restart in the middle of its sign-in", async () => {
    const first = await setup();
    const target = await oauthMcp();
    const tools = await first.open();
    await first.call(tools, "mcp_proxy_save", {
      server: { name: "docs", displayName: "Docs", transport: "http", target, auth: "oauth" },
    });
    const started = await first.call(tools, "mcp_proxy_sign_in", { name: "docs" });
    expect(started.text).toContain("MCP Proxy messages you here when the sign-in ends");
    // The tool's answer carries no link: the card does.
    expect(started.text).not.toContain("http");
    first.stop();
    // The sign-in died with the old process; the card's "New link" starts a fresh one.
    const second = await plugin({ dir: first.dir });
    const id = (await second.rpc(read, { scope: "" })).rows[0].id;
    const { url } = await second.rpc(change, { action: "login", scope: "", name: "docs", id });
    await allow(url);
    await expect
      .poll(() => second.sent.map((m) => m.id + ": " + m.text.split(".")[0]))
      .toEqual(["agent-1234567: MCP Proxy: the user signed in to Docs"]);
  });

  // Paseo 0.23 closes an RPC's context.paseo when its handler returns; the screens poll, so the last one is closed.
  for (const serverPaseo of [false, true])
    it("reaches the agent though RPCs' context.paseo closes" + (serverPaseo ? ", with server.paseo" : ""), async () => {
      const p = await setup({ scoped: true, serverPaseo, noSelf: true });
      const { trust } = await added(p, await oauthMcp());
      const url = await signInUrl(p, trust);
      await p.rpc(read, { scope: "workspace:ws-a" });
      await allow(url);
      await expect
        .poll(() => p.sent.map((m) => m.id + ": " + m.text.split(".")[0]))
        .toEqual(["agent-site: MCP Proxy: the user signed in to Cloud"]);
    });

  it("before any hook ran, trust posts the sign-in card while its RPC's context.paseo is open", async () => {
    const first = await setup({ scoped: true });
    const { trust } = await added(first, await oauthMcp());
    first.stop();
    const second = await plugin({ dir: first.dir, workspaces: places, scoped: true, noSelf: true });
    await second.rpc(read, { scope: "workspace:ws-a" });
    await signInUrl(second, trust);
    expect(signInCards(second).map((c) => c.id)).toEqual(["agent-site"]);
  });

  it("before any hook ran, an RPC sends what waits while its own context.paseo is open", async () => {
    const first = await setup({ scoped: true, onSend: () => Promise.reject(Error("Connection lost")) });
    const { trust } = await added(first, await oauthMcp());
    const url = await signInUrl(first, trust);
    await allow(url);
    await expect.poll(() => outbox(first.dir).length).toBe(1);
    first.stop();
    const second = await plugin({ dir: first.dir, scoped: true, noSelf: true });
    await second.rpc(read, { scope: "" });
    expect(second.sent.map((m) => m.id)).toEqual(["agent-site"]);
    expect(outbox(first.dir)).toEqual([]);
  });

  it("after a restart, a waiting message goes out with no hook, no screen open and no server.paseo", async () => {
    const down = { scoped: true, noSelf: true, onSend: () => Promise.reject(Error("Connection lost")) };
    const first = await setup(down);
    const { trust } = await added(first, await oauthMcp());
    const url = await signInUrl(first, trust);
    await allow(url);
    await expect.poll(() => outbox(first.dir).length).toBe(1);
    first.stop();
    const second = await plugin({ dir: first.dir, scoped: true });
    await expect.poll(() => second.sent.map((m) => m.id), { timeout: 8000 }).toEqual(["agent-site"]);
    expect(outbox(first.dir)).toEqual([]);
  }, 12000);

  it("keeps a message whose send failed, and sends it once Paseo takes it", async () => {
    const ids: Array<string | undefined> = [];
    const p = await setup({
      noSelf: true,
      onSend: (_id, { messageId }) => {
        ids.push(messageId);
        if (ids.length === 1) throw Error("Connection lost");
      },
    });
    const { trust } = await added(p, await oauthMcp());
    const url = await signInUrl(p, trust);
    await allow(url);
    await expect.poll(() => ids.length).toBe(1);
    expect(p.sent).toEqual([]);
    expect(outbox(p.dir)).toHaveLength(1);
    // The next checks send it, under the same message ID, so Paseo drops it if the first did arrive.
    await expect.poll(() => p.sent.length, { timeout: 12000 }).toBe(1);
    expect(ids).toEqual([expect.any(String), ids[0]]);
    expect(outbox(p.dir)).toEqual([]);
  }, 15000);

  it("sends nothing to an archived or unknown agent; the card still shows the state", async () => {
    for (const deps of [{ archived: ["agent-site"] }, { gone: ["agent-site"] }]) {
      const p = await setup(deps);
      const { trust } = await added(p, await oauthMcp());
      await trustIt(p, trust);
      await expect.poll(() => signInCards(p).length).toBe(1);
      await allow(signInCards(p)[0].item.data.url);
      await expect.poll(async () => (await p.rpc(read, { scope: "workspace:ws-a" })).rows[0].status).toBe("Connected");
      await new Promise((r) => setTimeout(r, 300));
      expect(p.sent).toEqual([]);
    }
  });

  it("keeps the trust when only scopes change, and asks again for anything else", async () => {
    const p = await setup();
    const target = await oauthMcp();
    const { site, tools, trust } = await added(p, target, { oauthClient: { id: "app", scopes: ["a:read"] } });
    await trustIt(p, trust);
    const trusted = async () => (await p.rpc(read, { scope: "workspace:ws-a" })).rows[0].trusted;
    expect(await trusted()).toBe(true);
    const save = (server: object) =>
      site.call(tools, "mcp_proxy_save", {
        server: { name: "cloud", displayName: "Cloud", transport: "http", target, auth: "oauth", ...server },
        scope: "workspace",
      });
    const widened = await save({ oauthClient: { id: "app", scopes: ["a:read", "a:write"] } });
    expect(await trusted()).toBe(true);
    expect(widened.text).toContain("Only its scopes changed, so it stays trusted");
    await save({ scopes: ["b:read"], oauthClient: { id: "app", scopes: ["a:read", "a:write"] } });
    expect(await trusted()).toBe(true);
    for (const change of [
      { oauthClient: { id: "app", scopes: ["a:read"], authorizeParams: { team: "T1" } } },
      { oauthClient: { id: "other-app", scopes: ["a:read"] } },
      { target: target + "/other", oauthClient: { id: "app", scopes: ["a:read"] } },
    ]) {
      const p2 = await setup();
      const first = await added(p2, target, { oauthClient: { id: "app", scopes: ["a:read"] } });
      await trustIt(p2, first.trust);
      await first.site.call(first.tools, "mcp_proxy_save", {
        server: { name: "cloud", displayName: "Cloud", transport: "http", target, auth: "oauth", ...change },
        scope: "workspace",
      });
      expect((await p2.rpc(read, { scope: "workspace:ws-a" })).rows[0].trusted).toBe(false);
    }
  });

  it("tells every agent that asked for the same MCP, once each", async () => {
    const p = await setup();
    const target = await oauthMcp();
    // Two agents add the same MCP before the user trusts it: both get the sign-in card, and both hear the end.
    const { trust } = await added(p, target);
    const other = p.inWorkspace("ws-a", "agent-other");
    await other.call(await other.open(), "mcp_proxy_save", {
      server: { name: "cloud", displayName: "Cloud", transport: "http", target, auth: "oauth" },
      scope: "workspace",
    });
    await other.turnEnd();
    await trustIt(p, trust);
    await expect.poll(() => signInCards(p).map((c) => c.id)).toEqual(["agent-site", "agent-other"]);
    await allow(signInCards(p)[0].item.data.url);
    await expect.poll(() => p.sent.map((m) => m.id).sort()).toEqual(["agent-other", "agent-site"]);
    await new Promise((r) => setTimeout(r, 300));
    expect(p.sent).toHaveLength(2);
    expect(new Set(p.sent.map((m) => m.text.split(".")[0]))).toEqual(
      new Set(["MCP Proxy: the user signed in to Cloud"]),
    );

    // Two agents each start a sign-in: the second link replaces the first, and both agents hear how it ended,
    // except one that finished it itself from a pasted address.
    const q = await setup();
    const docs = await oauthMcp();
    const one = q.inWorkspace("ws-a", "agent-one"),
      two = q.inWorkspace("ws-a", "agent-two"),
      three = q.inWorkspace("ws-a", "agent-three");
    const oneTools = await one.open();
    await one.call(oneTools, "mcp_proxy_save", {
      server: { name: "docs", displayName: "Docs", transport: "http", target: docs, auth: "oauth" },
    });
    for (const a of [one, two, three]) await a.call(await a.open(), "mcp_proxy_sign_in", { name: "docs" });
    const latest = new URL((await q.rpc(read, { scope: "workspace:ws-a" })).rows[0].signIn!);
    const pasted = latest.searchParams.get("redirect_uri") + "?code=ok&state=" + latest.searchParams.get("state");
    expect(
      (await two.call(await two.open(), "mcp_proxy_finish_sign_in", { name: "docs", callback: pasted })).text,
    ).toContain("Signed in to docs");
    await expect.poll(() => q.sent.map((m) => m.id).sort()).toEqual(["agent-one", "agent-three"]);
    await new Promise((r) => setTimeout(r, 300));
    expect(q.sent).toHaveLength(2);
  });

  it("finishes from an address the user pasted into the card, and tells the agent", async () => {
    const p = await setup();
    const { trust } = await added(p, await oauthMcp());
    await trustIt(p, trust);
    await expect.poll(() => signInCards(p).length).toBe(1);
    const url = new URL(signInCards(p)[0].item.data.url);
    // The fixture's callback is loopback, so the card offers the paste field.
    expect(loopback(url.href)).toBe(true);
    const row = async () => (await p.rpc(read, { scope: "workspace:ws-a" })).rows[0];
    const pasted = url.searchParams.get("redirect_uri") + "?code=ok&state=" + url.searchParams.get("state");
    // A wrong address fails on the card and leaves the sign-in waiting.
    await expect(
      p.rpc(signInLink, { id: (await row()).id, callback: "http://127.0.0.1:1/callback?code=x" }),
    ).rejects.toThrow();
    expect((await row()).status).toBe("Signing in");
    expect(await p.rpc(signInLink, { id: (await row()).id, callback: " " + pasted + "\n" })).toEqual({});
    await expect.poll(async () => (await row()).status).toBe("Connected");
    expect((await row()).signedIn).toBe(true);
    await expect
      .poll(() => p.sent.map((m) => m.id + ": " + m.text.split(".")[0]))
      .toEqual(["agent-site: MCP Proxy: the user signed in to Cloud"]);
  });

  it("shows why a sign-in failed on its card", async () => {
    const p = await setup();
    const { trust } = await added(p, await oauthMcp());
    await trustIt(p, trust);
    await expect.poll(() => signInCards(p).length).toBe(1);
    await deny(signInCards(p)[0].item.data.url);
    const row = async () => (await p.rpc(read, { scope: "workspace:ws-a" })).rows[0];
    await expect
      .poll(async () => (await row()).signInFailure)
      .toBe("the provider declined the sign-in (access_denied)");
    expect(signInView(await row(), true, signInCards(p)[0].item.data.url).text).toBe(
      "Sign-in failed: the provider declined the sign-in (access_denied)",
    );
  });

  it("never puts a link, code, state or token in a message or the activity log", async () => {
    const p = await setup();
    const { trust } = await added(p, await oauthMcp({ token: "secret-token-value" }));
    await trustIt(p, trust);
    await expect.poll(() => signInCards(p).length).toBe(1);
    const url = new URL(signInCards(p)[0].item.data.url);
    await allow(url.href);
    await expect.poll(() => p.sent.length).toBe(1);
    const said = JSON.stringify(p.sent) + JSON.stringify((await p.rpc(read, { scope: "workspace:ws-a" })).activity);
    const nextStepFile = readFileSync(join(p.dir, "plugin-data/lerenn/paseo-mcp-proxy/next-step.json"), "utf8");
    for (const text of [said, nextStepFile]) {
      for (const secret of ["secret-token-value", "code=ok", url.searchParams.get("state")!, url.origin, "http"])
        expect(text).not.toContain(secret);
    }
  });
});
