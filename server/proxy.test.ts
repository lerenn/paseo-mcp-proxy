import { afterEach, expect, it } from "vitest";
import { writeFileSync, symlinkSync, mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, get } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import type { AgentToolContext } from "@getpaseo/plugin/server";
import { Store, digest } from "./store";
import { ProxyRuntime } from "./proxy";
import { mcpId, toolName, definition, config } from "../shared/contracts";
import { auth } from "@modelcontextprotocol/sdk/client/auth.js";
import { Login } from "./oauth";

const context = { signal: new AbortController().signal } as AgentToolContext;
const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const fn of cleanup.reverse()) await fn();
  cleanup.length = 0;
});
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "proxy-"));
  const store = new Store(dir);
  const rt = new ProxyRuntime(store);
  const scope = join(dir, "project");
  rt.projects.add(scope);
  cleanup.push(
    () => rmSync(dir, { recursive: true, force: true }),
    () => rt.close(),
  );
  return { rt, store, scope, dir };
}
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
it.each([
  ["http", "http"],
  ["sse", "sse"],
  ["auto", "http"],
  ["auto", "sse"],
])("discovers, authenticates and calls with %s over %s", async (mode, transport) => {
  const { rt, store, scope } = setup();
  const mcp = new McpServer({ name: "fixture", version: "1" });
  mcp.registerTool("echo", { inputSchema: { word: z.string() } }, ({ word }) => ({
    content: [{ type: "text", text: word }],
  }));
  const http = new StreamableHTTPServerTransport({ sessionIdGenerator: () => "session" });
  let sse: SSEServerTransport;
  if (transport === "http") await mcp.connect(http);
  const target = await listen(
    createServer(async (req, res) => {
      if (req.headers.authorization !== "Bearer fixture") {
        res.writeHead(403).end();
        return;
      }
      if (transport === "http") await http.handleRequest(req, res);
      else if (req.method === "GET") {
        sse = new SSEServerTransport("/messages", res);
        await mcp.connect(sse);
      } else if (req.url === "/") res.writeHead(405).end();
      else await sse.handlePostMessage(req, res);
    }),
  );
  cleanup.push(() => mcp.close());
  const d = definition.parse({
    name: "test",
    transport: mode,
    target,
    auth: "key",
    instructions: "Use for shared docs.",
  });
  if (mode === "auto") {
    d.keyEnv = "PROXY_TEST_KEY";
    process.env.PROXY_TEST_KEY = "fixture";
    cleanup.push(() => delete process.env.PROXY_TEST_KEY);
  } else store.secret("", d).key = "fixture";
  store.write("", { servers: [d], disabled: [] });
  const {
    tools: [tool],
  } = await rt.session(scope, new Set());
  expect(tool?.name).toBe("test_echo");
  expect((await rt.session(scope, new Set())).instructions).toEqual([
    "MCP test (tools beginning with test_, e.g. test_echo)\nUse for shared docs.",
  ]);
  expect((await rt.session(scope, new Set(["test_echo"]))).instructions).toEqual([]);
  expect(tool.input.safeParse({}).success).toBe(false);
  expect((await tool.execute({ word: "hello" }, context)).text).toContain("hello");
  store.write(scope, { disabled: ["test"], servers: [] });
  expect((await tool.execute({}, context)).isError).toBe(true);
  expect((await rt.session("", new Set())).tools.length).toBe(1);
  store.write(scope, { servers: [d], disabled: [] });
  expect((await tool.execute({}, context)).isError).toBe(true);
  expect(rt.connections.size).toBe(1);
  expect((await rt.session(scope, new Set())).instructions).toEqual([]);
  expect(store.secret(scope, d).key).toBeUndefined();
  expect(readFileSync(store.path(scope), "utf8")).not.toContain("fixture");
});
it("requires trust before starting stdio and revokes tools on file changes", async () => {
  const { rt, store, scope, dir } = setup();
  const script = `
 const readline=require("node:readline")
 readline.createInterface({input:process.stdin}).on("line",line=>{
 const {id,method,params}=JSON.parse(line)
 if(id==null)return
 const result=method==="initialize"?{protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:"fixture",version:"1"}}:
 method==="tools/list"?{tools:[{name:"cwd",inputSchema:{type:"object"}}]}:{content:[{type:"text",text:process.cwd()}]}
 console.log(JSON.stringify({jsonrpc:"2.0",id,result}))
 })`;
  const d = definition.parse({
    name: "local",
    instructions: "Project only.",
    transport: "stdio",
    target: process.execPath,
    args: ["-e", script],
  });
  store.write(scope, { servers: [d], disabled: [] });
  expect(await rt.session(scope, new Set())).toEqual({ tools: [], instructions: [] });
  expect(rt.connections.size).toBe(0);
  store.trust(digest(scope, d), scope);
  expect(new ProxyRuntime(new Store(dir)).projects.has(scope)).toBe(true);
  expect(new Store(dir).trusted(digest(scope, d))).toBe(true);
  const {
    tools: [tool],
  } = await rt.session(scope, new Set());
  expect((await tool.execute({}, context)).text).toContain(scope);
  expect((await rt.session(scope, new Set())).instructions[0]).toContain("Project only.");
  store.setDisconnected(scope, d, true);
  expect((await tool.execute({}, context)).isError).toBe(true);
  expect(rt.connections.size).toBe(0);
  expect((await rt.session(scope, new Set())).tools).toHaveLength(0);
  store.setDisconnected(scope, d, false);
  expect((await rt.session(scope, new Set())).tools).toHaveLength(1);
  store.setDisabled(scope, d, true);
  expect((await rt.session(scope, new Set())).instructions).toEqual([]);
  store.setDisabled(scope, d, false);
  store.write(scope, { servers: [{ ...d, instructions: "Changed guidance." }], disabled: [] });
  expect((await tool.execute({}, context)).isError).toBe(true);
  expect(rt.connections.size).toBe(0);
});
it.each(["browser", "manual", "registered", "public", "environment"])(
  "completes OAuth with a validated %s callback and PKCE",
  async (mode) => {
    const { store, rt } = setup();
    const fixed = mode === "environment" || mode === "registered" || mode === "public";
    const supplied = mode === "environment" || mode === "registered" ? "example-secret" : undefined;
    const forms: URLSearchParams[] = [];
    let revoked = false;
    let origin = "";
    let challenge = "";
    origin = await listen(
      createServer(async (req, res) => {
        res.setHeader("content-type", "application/json");
        if (req.url?.includes("oauth-protected-resource"))
          res.end(JSON.stringify({ resource: origin, authorization_servers: [origin] }));
        else if (req.url?.includes("well-known"))
          res.end(
            JSON.stringify({
              issuer: origin,
              authorization_endpoint: origin + "/authorize",
              token_endpoint: origin + "/token",
              registration_endpoint: fixed ? undefined : origin + "/register",
              token_endpoint_auth_methods_supported: fixed ? ["client_secret_post", "none"] : undefined,
              response_types_supported: ["code"],
              code_challenge_methods_supported: ["S256"],
            }),
          );
        else if (req.url === "/register") {
          let body = "";
          for await (const part of req) body += part;
          res.end(JSON.stringify({ ...JSON.parse(body), client_id: "client" }));
        } else if (req.url === "/token") {
          let body = "";
          for await (const part of req) body += part;
          const form = new URLSearchParams(body);
          forms.push(form);
          if (form.get("refresh_token") === "refresh") {
            if (revoked) {
              res.writeHead(400).end(JSON.stringify({ error: "invalid_grant" }));
              return;
            }
            res.end(JSON.stringify({ access_token: "renewed", token_type: "Bearer" }));
            return;
          }
          const verifier = form.get("code_verifier")!;
          const { createHash } = await import("node:crypto");
          challenge = createHash("sha256").update(verifier).digest("base64url");
          res.end(JSON.stringify({ access_token: "token", token_type: "Bearer", refresh_token: "refresh" }));
        } else res.writeHead(401, { "www-authenticate": "Bearer" }).end();
      }),
    );
    const d = definition.parse({
      target: origin,
      name: "auth",
      auth: mode === "manual" ? "auto" : "oauth",
      transport: "http",
    });
    if (fixed) {
      const temp = createServer();
      const port = Number(new URL(await listen(temp)).port);
      await new Promise<void>((resolve) => temp.close(() => resolve()));
      d.oauthClient = { id: "fixed", port };
      if (mode === "environment") {
        d.oauthClient = { id: "${MCP_FIXTURE_ID}", port, secretEnv: "MCP_FIXTURE_SECRET" };
        store.write("", { servers: [d], disabled: [] });
        writeFileSync(join(store.path(""), "..", ".env"), "MCP_FIXTURE_ID=fixed\nMCP_FIXTURE_SECRET=example-secret", {
          mode: 0o600,
        });
      } else if (supplied) store.setClientSecret("", d, supplied);
    }
    const resolved = store.environment("").resolve(d);
    const login = new Login(
      store.secret("", d, resolved.server),
      () => store.persist(),
      resolved.server.oauthClient,
      resolved.clientSecret ?? store.clientSecret("", d, resolved.server),
    );
    cleanup.push(() => login.close());
    const url = new URL(await login.begin(origin, () => {}));
    // A sign-in waits as long as providers keep an authorization code: up to ten minutes (RFC 6749 4.1.2).
    expect((login as unknown as { timer: { _idleTimeout: number } }).timer._idleTimeout).toBe(600000);
    if (fixed) {
      expect(url.searchParams.get("client_id")).toBe("fixed");
      expect(url.searchParams.get("redirect_uri")).toBe("http://localhost:" + d.oauthClient!.port + "/callback");
      expect(url.href).not.toContain("example-secret");
    }
    const callback = url.searchParams.get("redirect_uri") + "?code=ok&state=";
    expect((await fetch(callback + "wrong")).status).toBe(400);
    const valid = callback + url.searchParams.get("state");
    if (mode === "manual") {
      await expect(login.finish(callback + "wrong")).rejects.toThrow("another sign-in");
      await expect(login.finish(valid.replace("127.0.0.1", "example.org"))).rejects.toThrow(
        "isn't this sign-in's callback",
      );
      expect(await login.finish(valid)).toBe(true);
    } else expect(await (await fetch(valid)).text()).toContain("Connected");
    await expect(login.finish(valid)).rejects.toThrow("expired or was cancelled");
    expect(login.tokens()?.refresh_token).toBe("refresh");
    expect(challenge).toBe(url.searchParams.get("code_challenge"));
    expect(await auth(login, { serverUrl: origin })).toBe("AUTHORIZED");
    expect(login.tokens()?.access_token).toBe("renewed");
    expect(login.tokens()?.refresh_token).toBe("refresh");
    if (fixed) {
      expect(forms).toHaveLength(2);
      for (const form of forms) {
        expect(form.get("client_id")).toBe("fixed");
        expect(form.get("client_secret")).toBe(supplied ?? null);
      }
    }
    revoked = true;
    store.write("", { servers: [d], disabled: [] });
    await rt.session("", new Set());
    expect(rt.reconcile("").rows[0].status).toBe("Sign in required");
    expect(rt.attentionCount()).toBe(1);
  },
);
it("routes concurrent sign-ins through a configured external callback", async () => {
  const { store, rt } = setup();
  const registered: string[][] = [];
  let origin = "";
  origin = await listen(
    createServer(async (req, res) => {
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
      else if (req.url === "/register") {
        registered.push(JSON.parse(body).redirect_uris);
        res.end(JSON.stringify({ ...JSON.parse(body), client_id: "client" }));
      } else if (req.url === "/token") res.end(JSON.stringify({ access_token: "token", token_type: "Bearer" }));
      else res.writeHead(401, { "www-authenticate": "Bearer" }).end();
    }),
  );
  const temp = createServer();
  const port = Number(new URL(await listen(temp)).port);
  await new Promise<void>((resolve) => temp.close(() => resolve()));
  // Stands in for a reverse proxy that strips its path prefix.
  const external =
    (await listen(
      createServer(async (req, res) => {
        const response = await fetch("http://127.0.0.1:" + port + "/" + new URL(req.url!, origin).search);
        res.writeHead(response.status).end(await response.text());
      }),
    )) + "/mcp-callback";
  const servers = [
    definition.parse({ name: "one", transport: "http", target: origin, auth: "oauth" }),
    definition.parse({
      name: "two",
      transport: "http",
      target: origin,
      auth: "oauth",
      oauthClient: { id: "fixed", port: 43127 },
    }),
  ];
  const oauthCallback = config.parse({ oauthCallback: { url: external, port, path: "/" } }).oauthCallback;
  expect(oauthCallback).toEqual({ url: external, host: "127.0.0.1", port, path: "/" });
  store.write("", { servers, disabled: [], oauthCallback });
  rt.reconcile("");
  const connections = servers.map((s) => rt.connections.get(digest("", s))!);
  const urls = (await Promise.all(connections.map((c) => c.signIn()))).map((u) => new URL(u));
  expect(urls.map((u) => u.searchParams.get("redirect_uri"))).toEqual([external, external]);
  expect(urls.map((u) => u.searchParams.get("client_id"))).toEqual(["client", "fixed"]);
  expect(registered).toEqual([[external]]);
  expect((await fetch(external + "?code=ok&state=wrong")).status).toBe(400);
  await new Promise<void>((resolve, reject) => {
    get({ host: "127.0.0.1", port, path: "//[" }, (response) => {
      response.resume();
      if (response.statusCode === 400) resolve();
      else reject(Error("Expected malformed callback to return 400"));
    }).on("error", reject);
  });
  // Only the callback path answers, even while sign-ins are pending.
  for (const path of ["/other", "/mcp-callback", "/favicon.ico"])
    expect(
      (await fetch("http://127.0.0.1:" + port + path + "?code=ok&state=" + urls[0].searchParams.get("state"))).status,
    ).toBe(404);
  for (const u of urls)
    expect(await (await fetch(external + "?code=ok&state=" + u.searchParams.get("state"))).text()).toContain(
      "Connected",
    );
  await expect(fetch("http://127.0.0.1:" + port + "/")).rejects.toThrow();
  await expect(
    connections[0].finishSignIn(external + "?code=ok&state=" + urls[0].searchParams.get("state")),
  ).rejects.toThrow("expired or was cancelled");
});
it("cancels one sign-in on the external callback and closes it after the last one ends", async () => {
  const { store, rt } = setup();
  let origin = "";
  origin = await listen(
    createServer(async (req, res) => {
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
      else if (req.url === "/token") res.end(JSON.stringify({ access_token: "token", token_type: "Bearer" }));
      else res.writeHead(401, { "www-authenticate": "Bearer" }).end();
    }),
  );
  const temp = createServer();
  const port = Number(new URL(await listen(temp)).port);
  await new Promise<void>((resolve) => temp.close(() => resolve()));
  const external = "http://127.0.0.1:" + port + "/callback";
  const servers = ["one", "two"].map((name) =>
    definition.parse({ name, transport: "http", target: origin, auth: "oauth" }),
  );
  const oauthCallback = config.parse({ oauthCallback: { url: external, port } }).oauthCallback;
  store.write("", { servers, disabled: [], oauthCallback });
  rt.reconcile("");
  const connections = servers.map((s) => rt.connections.get(digest("", s))!);
  expect(connections[0].cancelSignIn()).toBe(false);
  const urls = (await Promise.all(connections.map((c) => c.signIn()))).map((u) => new URL(u));
  const callback = (u: URL) => external + "?code=ok&state=" + u.searchParams.get("state");
  expect(connections[0].cancelSignIn()).toBe(true);
  expect(rt.reconcile("").rows.map((r) => [r.status, r.signInCancelled])).toEqual([
    ["Sign in required", true],
    ["Signing in", undefined],
  ]);
  // The other sign-in keeps the shared listener, which no longer accepts the cancelled one.
  expect((await fetch(callback(urls[0]))).status).toBe(400);
  expect(connections[1].cancelSignIn()).toBe(true);
  await expect(fetch(callback(urls[1]))).rejects.toThrow();
  expect(rt.reconcile("").rows.map((r) => r.status)).toEqual(["Sign in required", "Sign in required"]);
  expect(store.isDisconnected("", servers[0])).toBe(false);
});
it("generates valid and distinct Paseo names", () => {
  expect(toolName("linear", "list_issues")).toBe("linear_list_issues");
  expect(toolName("9-server", "A.B".repeat(50))).toMatch(/^[a-z][a-z0-9_]{0,63}$/);
  expect(toolName("s", "a.b")).not.toBe(toolName("s", "a-b"));
});
it("recovers after a failed connection without opening a new agent", async () => {
  const { rt, store } = setup();
  const server = new McpServer({ name: "fixture", version: "1" });
  server.registerTool("ping", {}, () => ({ content: [{ type: "text", text: "pong" }] }));
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => "retry" });
  await server.connect(transport);
  let online = false;
  const target = await listen(
    createServer(async (req, res) => {
      if (!online) {
        res.writeHead(503).end();
        return;
      }
      await transport.handleRequest(req, res);
    }),
  );
  cleanup.push(() => server.close());
  const d = definition.parse({ name: "recover", transport: "http", target });
  store.write("", { servers: [d], disabled: [] });
  rt.reconcile("");
  const connection = rt.connections.get(digest("", d))!;
  await connection.refresh();
  expect(connection.status).toContain("retrying");
  online = true;
  await new Promise((resolve) => setTimeout(resolve, 1100));
  rt.reconcile("");
  await connection.refresh();
  expect(connection.status).toBe("Connected");
  expect(connection.tools[0].name).toBe("ping");
});
it("lists every definition once in overview while keeping project results scoped", () => {
  const { rt, store, scope, dir } = setup();
  const other = join(dir, "other");
  rt.projects.add(other);
  const server = definition.parse({ name: "docs", transport: "http", target: "https://example.org", disabled: true });
  for (const root of ["", scope, other]) store.write(root, { servers: [server], disabled: [] });
  expect(rt.reconcile("", true).rows.map((r) => r.scope)).toEqual(["", scope, other]);
  expect(rt.reconcile(scope).rows.map((r) => r.scope)).toEqual(["", scope]);
  expect(rt.effective(scope).map((r) => r.scope)).toEqual([scope]);
});
it.each([
  ['Bearer resource_metadata="https://example.org/meta"', "Sign in required"],
  ["ApiKey", "API key required"],
  ["Bearer", "Authentication required"],
])("auto auth handles %s", async (challenge, status) => {
  const { rt, store } = setup();
  const headers: string[] = [];
  const target = await listen(
    createServer((req, res) => {
      headers.push(req.headers.authorization ?? "");
      res.writeHead(401, { "WWW-Authenticate": challenge }).end();
    }),
  );
  const d = definition.parse({ name: "test", transport: "auto", target, auth: "auto" });
  store.write("", { servers: [d], disabled: [] });
  await rt.session("", new Set());
  expect(rt.reconcile("").rows[0].status).toBe(status);
  expect(headers).toEqual([""]);
});

it("normalizes separators and keeps credentials across display name edits", () => {
  expect(mcpId(" -- Démo  /  API___--- v2 !!! ")).toBe("demo-api-v2");
  expect(mcpId("! / -")).toBe("");
  const { store } = setup();
  const legacy = definition.parse({ name: "Linear", target: "https://example.org", transport: "http", auth: "key" });
  expect(legacy.name).toBe("Linear");
  store.secret("", legacy).key = "fixture";
  expect(store.secret("", { ...legacy, displayName: "Linear (Dev)", instructions: "Use for issues." }).key).toBe(
    "fixture",
  );
});

it("counts sign-ins and persists local toggles through RPC without writing either config", async () => {
  const { dir, store, scope } = setup();
  const d = definition.parse({ name: "docs", transport: "http", target: "https://example.org", auth: "oauth" });
  const roots = ["", scope];
  for (const root of roots) store.write(root, { servers: [d], disabled: [] });
  store.trust(digest(scope, d), scope);
  const files = () => roots.map((root) => readFileSync(store.path(root), "utf8"));
  const before = files();
  const { default: contribute } = await import("../index.server");
  const { attention, change, read } = await import("../shared/contracts");
  const handlers = new Map<unknown, Function>();
  const previous = process.env.PASEO_HOME;
  process.env.PASEO_HOME = dir;
  let stop;
  try {
    stop = contribute({
      addHook() {},
      handle(contract: unknown, fn: Function) {
        handlers.set(contract, fn);
      },
    } as unknown as import("@getpaseo/plugin/server").PluginServerContext);
  } finally {
    if (previous === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previous;
  }
  cleanup.push(stop);
  const ctx = {
    paseo: { projects: { list: async () => ({ projects: [{ projectRootPath: scope, projectDisplayName: "Demo" }] }) } },
  };
  const count = async () => (await handlers.get(attention)!({}, ctx)).count;
  const toggle = async (scope: string, action: string) =>
    handlers.get(change)!(change.input.parse({ scope, name: d.name, id: digest(scope, d), action }), ctx);
  expect(await count()).toBe(2);
  await toggle(scope, "disconnect");
  expect(new Store(dir).isDisconnected(scope, d)).toBe(true);
  expect(await count()).toBe(1);
  expect((await handlers.get(read)!({ scope }, ctx)).rows[1].status).toBe("Disconnected");
  await toggle(scope, "connect");
  expect(await count()).toBe(2);
  expect(new Store(dir).isDisconnected(scope, d)).toBe(false);
  await toggle(scope, "disable");
  expect(await count()).toBe(1);
  expect(new Store(dir).isDisabled(scope, d)).toBe(true);
  expect(new Store(dir).isDisabled("", d)).toBe(false);
  const result = await handlers.get(read)!({ scope }, ctx);
  expect(result.rows.map((r: { status: string }) => r.status)).toEqual(["Sign in required", "Disabled"]);
  await toggle("", "disable");
  expect(await count()).toBe(0);
  await toggle(scope, "enable");
  expect(await count()).toBe(1);
  expect(files()).toEqual(before);
});

it("accepts up to 500 characters of optional agent guidance", () => {
  const d = { name: "docs", transport: "http", target: "https://example.org" };
  expect(definition.parse({ ...d, instructions: "a".repeat(500) }).instructions).toHaveLength(500);
  expect(definition.safeParse({ ...d, instructions: "a".repeat(501) }).success).toBe(false);
  expect(definition.parse(d).instructions).toBeUndefined();
});

it("appends only the project guidance to the open hook and preserves other prompts", async () => {
  const { dir, store, scope } = setup();
  const script = `require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
 const {id,method,params}=JSON.parse(line)
 if(id==null)return
 const result=method==="initialize"?{protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:"fixture",version:"1"}}:
 {tools:["search","list"].map(name=>({name,inputSchema:{type:"object"}}))}
 console.log(JSON.stringify({jsonrpc:"2.0",id,result}))
 })`;
  const d = definition.parse({
    name: "annie-dev",
    instructions: "Dev infrastructure only.",
    transport: "stdio",
    target: process.execPath,
    args: ["-e", script],
  });
  store.write("", { servers: [{ ...d, instructions: "Global guidance." }], disabled: [] });
  store.write(scope, { servers: [d], disabled: [] });
  store.trust(digest(scope, d), scope);
  const { default: contribute } = await import("../index.server");
  const hooks = new Map<string, Function>();
  const previous = process.env.PASEO_HOME;
  process.env.PASEO_HOME = dir;
  try {
    cleanup.push(
      contribute({
        handle() {},
        addHook(name: string, fn: Function) {
          hooks.set(name, fn);
        },
      } as unknown as import("@getpaseo/plugin/server").PluginServerContext),
    );
  } finally {
    if (previous === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previous;
  }
  const request = {
    workspaceId: "workspace",
    purpose: "interactive",
    tools: [],
    appendSystemPrompt: ["Existing prompt"],
  };
  const ctx = { paseo: { workspaces: { ref: () => ({ refresh: async () => ({ projectRootPath: scope }) }) } } };
  const result = await hooks.get("agent.open.before")!({ request }, ctx);
  expect(result.tools).toHaveLength(2);
  expect(result.appendSystemPrompt).toEqual(["Existing prompt", expect.stringContaining("Dev infrastructure only.")]);
  expect(result.appendSystemPrompt[1]).toContain("annie_dev_");
  expect(result.appendSystemPrompt[1]).toContain(result.tools[0].name);
  const open = (extra: object) => hooks.get("agent.open.before")!({ request: { ...request, ...extra } }, ctx);
  expect(await open({ background: true })).toBeUndefined();
  expect(await open({ capabilities: { tools: false } })).toBeUndefined();
  const [first, second] = result.tools;
  const filtered = await open({
    capabilities: { disabledTools: [first.name] },
  });
  expect(filtered.tools.map((t: { name: string }) => t.name)).toEqual([second.name]);
  expect(filtered.appendSystemPrompt[1]).toContain(second.name);
  const none = await open({
    capabilities: { disabledTools: [first.name, second.name] },
  });
  expect(none.tools).toEqual([]);
  expect(none.appendSystemPrompt).toEqual(request.appendSystemPrompt);

  store.write("", { servers: [], disabled: [], toolMode: "search" });
  const search = await open({ capabilities: { disabledTools: [first.name] } });
  const [find, call] = search.tools;
  expect(JSON.parse((await find.execute({ query: "" })).text)).toEqual([
    expect.objectContaining({ name: second.name }),
  ]);
  expect(await call.execute({ name: first.name, arguments: {} }, ctx)).toMatchObject({ isError: true });
  const limited = await open({ capabilities: { disabledTools: ["mcp_call"] } });
  expect(limited.tools).toEqual([expect.objectContaining({ name: "mcp_search" })]);
});

it("isolates dotenv sources, rotates keys and never exposes resolved credentials", async () => {
  const { store, rt, scope, dir } = setup();
  const d = definition.parse({
    name: "local",
    transport: "stdio",
    auth: "key",
    header: "ACCESS_KEY",
    keyEnv: "TEST_CREDENTIAL",
    target: "${TEST_NODE}",
    args: [
      "-e",
      `if(process.env.ACCESS_KEY!=="rotated-"+"value" ||process.env.EXTRA!=="pre-abc"||process.env.TEST_CREDENTIAL)process.exit(1);
 require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
 const {id,method,params}=JSON.parse(line)
 if(id==null)return
 const result=method==="initialize"?{protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:"fixture",version:"1"}}:
 {tools:[{name:"ready",inputSchema:{type:"object"}}]}
 console.log(JSON.stringify({jsonrpc:"2.0",id,result}))
 })`,
      "${EXTRA_ARG}",
    ],
    env: { EXTRA: "pre-${TEST_EXTRA}" },
  });
  store.write("", { servers: [], disabled: [] });
  store.write(scope, { servers: [d], disabled: [] });
  const file = (root: string) => join(store.path(root), "..", ".env");
  writeFileSync(file(""), "TEST_NODE=" + process.execPath + "\nEXTRA_ARG=abc\nTEST_EXTRA=xyz", { mode: 0o600 });
  writeFileSync(file(scope), "TEST_EXTRA=abc", { mode: 0o600 });
  expect(rt.reconcile(scope).rows[0].status).toBe("Trust required");
  store.trust(store.approval(scope, d), scope);
  expect(rt.reconcile(scope).rows[0].status).toContain("TEST_CREDENTIAL");
  writeFileSync(file(scope), "TEST_EXTRA=abc\nTEST_CREDENTIAL=rotated-value");
  expect((await rt.session(scope, new Set())).tools).toHaveLength(1);
  expect(JSON.stringify(rt.reconcile(scope))).not.toContain("rotated-value");
  expect(readFileSync(join(dir, "plugin-data/lerenn/paseo-mcp-proxy/private.json"), "utf8")).not.toContain(
    "rotated-value",
  );
  const old = rt.connections.get(digest(scope, d));
  writeFileSync(file(scope), "TEST_EXTRA=abc\nTEST_CREDENTIAL=next");
  rt.reconcile(scope);
  expect(rt.connections.get(digest(scope, d))).not.toBe(old);
  writeFileSync(file(scope), "TEST_EXTRA=abc\nTEST_NODE=/other\nTEST_CREDENTIAL=next");
  expect(rt.reconcile(scope).rows[0].status).toBe("Trust required");
  expect(rt.connections.size).toBe(0);
  rmSync(file(scope));
  symlinkSync(file(""), file(scope));
  expect(rt.reconcile(scope).rows[0].status).toContain("is a symlink");
});

it("prefers daemon variables and rejects invalid expanded URLs without showing values", () => {
  const { store, scope } = setup();
  const d = definition.parse({ name: "url", transport: "auto", target: "${PROXY_TEST_URL}" });
  for (const root of ["", scope]) {
    store.write(root, { servers: [], disabled: [] });
    writeFileSync(
      join(store.path(root), "..", ".env"),
      "PROXY_TEST_URL=https://" + (root ? "project" : "global") + ".example.org",
      { mode: 0o600 },
    );
  }
  expect(store.environment(scope).resolve(d).server.target).toContain("project.");
  expect(store.environment("").resolve(d).server.target).toContain("global.");
  process.env.PROXY_TEST_URL = "https://daemon.example.org";
  cleanup.push(() => delete process.env.PROXY_TEST_URL);
  expect(store.environment(scope).resolve(d).server.target).toContain("daemon.");
  process.env.PROXY_TEST_URL = "https://secret@example.org";
  expect(() => store.environment(scope).resolve(d)).toThrow("Invalid resolved MCP target");
});
it("never reuses saved tokens across resolved endpoints", () => {
  const { store } = setup();
  const d = definition.parse({ target: "${SERVICE_URL}", name: "service", transport: "http", auth: "oauth" });
  const first = { ...d, target: "https://first.example.org" };
  const second = { ...d, target: "https://second.example.org" };
  store.setClientSecret("", d, "private", first);
  expect(store.clientSecret("", d, first)).toBe("private");
  expect(store.clientSecret("", d, second)).toBeUndefined();
});

it("searches and calls tools in search mode, including servers connected after the session opened", async () => {
  const { rt, store, scope } = setup();
  const mcp = new McpServer({ name: "fixture", version: "1" });
  mcp.registerTool("echo", { description: "Repeat a word", inputSchema: { word: z.string() } }, ({ word }) => ({
    content: [{ type: "text", text: word }],
  }));
  mcp.registerTool("reverse", { description: "Reverse a word", inputSchema: { word: z.string() } }, ({ word }) => ({
    content: [{ type: "text", text: [...word].reverse().join("") }],
  }));
  const http = new StreamableHTTPServerTransport({ sessionIdGenerator: () => "session" });
  await mcp.connect(http);
  cleanup.push(() => mcp.close());
  const target = await listen(createServer((req, res) => http.handleRequest(req, res)));
  store.write("", { servers: [], disabled: [], toolMode: "search" });
  const opened = await rt.session(scope, new Set());
  expect(opened.tools.map((t) => t.name)).toEqual(["mcp_search", "mcp_call"]);
  const [search, call] = opened.tools;
  expect((await search.execute({ query: "echo" }, context)).text).toBe("No matching MCP tools.");
  const d = definition.parse({ name: "acme", transport: "http", target, instructions: "Use for words." });
  store.write("", { servers: [d], disabled: [], toolMode: "search" });
  const found = JSON.parse((await search.execute({ query: "repeat word" }, context)).text!);
  expect(found.map((t: { name: string }) => t.name)).toEqual(["acme_echo", "acme_reverse"]);
  expect(found[0]).toMatchObject({ mcp: "acme", description: "Repeat a word" });
  expect(found[0].inputSchema.properties.word).toBeDefined();
  expect((await call.execute({ name: "acme_reverse", arguments: { word: "abc" } }, context)).text).toContain("cba");
  expect((await call.execute({ name: "acme_missing", arguments: {} }, context)).isError).toBe(true);
  store.write("", { servers: [d], disabled: [] });
  expect((await rt.session("", new Set())).tools.map((t) => t.name)).toEqual(["acme_echo", "acme_reverse"]);
  store.write("", { servers: [d], disabled: [], toolMode: "search" });
  const reopened = await rt.session(scope, new Set(["mcp_call"]));
  expect(reopened.instructions).toEqual([]);
  expect(reopened.tools.map((t) => t.name)).toEqual(["mcp_search"]);
  expect(reopened.tools[0].description).toContain("MCP acme: Use for words.");
  const pending = call.execute({ name: "acme_reverse", arguments: { word: "abc" } }, context);
  store.write("", { servers: [{ ...d, disabledTools: ["reverse"] }], disabled: [], toolMode: "search" });
  expect((await pending).isError).toBe(true);
  expect((await call.execute({ name: "acme_reverse", arguments: { word: "abc" } }, context)).isError).toBe(true);
  store.write(scope, { servers: [], disabled: ["acme"] });
  expect((await call.execute({ name: "acme_echo", arguments: { word: "hi" } }, context)).isError).toBe(true);
});
