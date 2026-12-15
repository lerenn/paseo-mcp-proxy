import { afterEach, expect, it } from "vitest";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import type { AgentToolContext } from "@getpaseo/plugin/server";
import { Store, digest } from "./store";
import { ProxyRuntime } from "./proxy";
import { toolName, definition } from "../shared/contracts";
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
  const d = definition.parse({ name: "test", transport: mode, target, auth: "key" });
  store.secret("", d).key = "fixture";
  store.write("", { servers: [d], disabled: [] });
  const [tool] = await rt.tools(scope, new Set());
  expect(tool?.name).toBe("test_echo");
  expect(tool.input.safeParse({}).success).toBe(false);
  expect((await tool.execute({ word: "hello" }, context)).text).toContain("hello");
  store.write(scope, { disabled: ["test"], servers: [] });
  expect((await tool.execute({}, context)).isError).toBe(true);
  expect((await rt.tools("", new Set())).length).toBe(1);
  store.write(scope, { servers: [d], disabled: [] });
  expect((await tool.execute({}, context)).isError).toBe(true);
  expect(rt.connections.size).toBe(1);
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
  const d = definition.parse({ name: "local", transport: "stdio", target: process.execPath, args: ["-e", script] });
  store.write(scope, { servers: [d], disabled: [] });
  expect(await rt.tools(scope, new Set())).toEqual([]);
  expect(rt.connections.size).toBe(0);
  store.trust(digest(scope, d), scope);
  expect(new ProxyRuntime(new Store(dir)).projects.has(scope)).toBe(true);
  expect(new Store(dir).trusted(digest(scope, d))).toBe(true);
  const [tool] = await rt.tools(scope, new Set());
  expect((await tool.execute({}, context)).text).toContain(scope);
  store.write(scope, { servers: [{ ...d, args: [] }], disabled: [] });
  expect((await tool.execute({}, context)).isError).toBe(true);
  expect(rt.connections.size).toBe(0);
});
it.each(["browser", "manual"])("completes OAuth with a validated %s callback and PKCE", async (mode) => {
  const { store } = setup();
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
            registration_endpoint: origin + "/register",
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
        if (form.get("refresh_token") === "refresh") {
          res.end(JSON.stringify({ access_token: "renewed", token_type: "Bearer" }));
          return;
        }
        const verifier = form.get("code_verifier")!;
        const { createHash } = await import("node:crypto");
        challenge = createHash("sha256").update(verifier).digest("base64url");
        res.end(JSON.stringify({ access_token: "token", token_type: "Bearer", refresh_token: "refresh" }));
      } else res.writeHead(404).end();
    }),
  );
  const d = definition.parse({ target: origin, name: "auth", auth: "oauth", transport: "http" });
  const login = new Login(store.secret("", d), () => store.persist());
  cleanup.push(() => login.close());
  const url = new URL(await login.begin(origin, () => {}));
  const callback = url.searchParams.get("redirect_uri") + "?code=ok&state=";
  expect((await fetch(callback + "wrong")).status).toBe(400);
  const valid = callback + url.searchParams.get("state");
  if (mode === "manual") {
    await expect(login.finish(callback + "wrong")).rejects.toThrow("Invalid");
    await expect(login.finish(valid.replace("127.0.0.1", "example.org"))).rejects.toThrow("Invalid");
    expect(await login.finish(valid)).toBe(true);
  } else expect(await (await fetch(valid)).text()).toContain("Connected");
  await expect(login.finish(valid)).rejects.toThrow("Invalid");
  expect(login.tokens()?.refresh_token).toBe("refresh");
  expect(challenge).toBe(url.searchParams.get("code_challenge"));
  expect(await auth(login, { serverUrl: origin })).toBe("AUTHORIZED");
  expect(login.tokens()?.access_token).toBe("renewed");
  expect(login.tokens()?.refresh_token).toBe("refresh");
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
  await rt.tools("", new Set());
  expect(rt.reconcile("").rows[0].status).toBe(status);
  expect(headers).toEqual([""]);
});
