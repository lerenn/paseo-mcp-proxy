import { afterEach, expect, it, vi } from "vitest";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  rmSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, request } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import { CallToolRequestSchema, McpError } from "@modelcontextprotocol/sdk/types.js";
import type { AgentToolContext } from "@getpaseo/plugin/server";
import { Store } from "./store";
import { ProxyRuntime } from "./proxy";
import { Endpoint, endpointKey, url } from "./endpoint";
import { callLimit, definition } from "../shared/contracts";

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const fn of cleanup.reverse()) await fn();
  cleanup.length = 0;
});
async function freePort() {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as { port: number };
  await new Promise((resolve) => probe.close(resolve));
  return port;
}
async function fixture(extra?: (mcp: McpServer) => void) {
  const mcp = new McpServer({ name: "fixture", version: "1" });
  extra?.(mcp);
  mcp.registerTool("echo", { inputSchema: { word: z.string() } }, ({ word }) => ({
    content: [{ type: "text", text: word }],
  }));
  mcp.registerTool("erase", { inputSchema: {} }, () => ({
    content: [{ type: "text", text: "erased" }],
  }));
  const http = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => "session",
  });
  await mcp.connect(http);
  const server = createServer((req, res) => void http.handleRequest(req, res));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => {
    server.closeAllConnections();
    server.close();
    return mcp.close();
  });
  return "http://127.0.0.1:" + (server.address() as { port: number }).port;
}
async function client(port: number, key: string) {
  const c = new Client({ name: "local-client", version: "1" });
  await c.connect(
    new StreamableHTTPClientTransport(new URL(url(port)), {
      requestInit: { headers: { Authorization: "Bearer " + key } },
    }),
  );
  cleanup.push(() => c.close());
  return c;
}
async function until(check: () => Promise<boolean>) {
  for (let i = 0; i < 100 && !(await check()); i++) await new Promise((r) => setTimeout(r, 20));
}
const up = (port: number) =>
  fetch(url(port), { method: "POST" }).then(
    () => true,
    () => false,
  );

it("serves global MCPs to local clients with a bearer key only when enabled", async () => {
  const dir = mkdtempSync(join(tmpdir(), "endpoint-"));
  const store = new Store(dir);
  const rt = new ProxyRuntime(store);
  const scope = join(dir, "project");
  rt.projects.add(scope);
  const keyFile = join(dir, "plugin-data/lerenn/paseo-mcp-proxy/endpoint.key");
  const endpoint = new Endpoint(rt, keyFile);
  cleanup.push(
    () => rmSync(dir, { recursive: true, force: true }),
    () => rt.close(),
    () => endpoint.close(),
  );
  const target = await fixture();
  const port = await freePort();
  const docs = definition.parse({
    name: "docs",
    transport: "http",
    target,
    instructions: "Use for shared docs.",
    disabledTools: ["erase"],
  });
  const paused = definition.parse({
    name: "paused",
    transport: "http",
    target,
    disabled: true,
  });
  const local = definition.parse({ name: "local", transport: "http", target });
  store.write(scope, { servers: [local], disabled: [] });
  store.write("", { servers: [docs, paused], disabled: [] });

  // Off by default.
  endpoint.sync();
  expect(await up(port)).toBe(false);

  store.write("", {
    servers: [docs, paused],
    disabled: [],
    endpoint: { port },
  });
  rt.reconcile("", true);
  endpoint.sync();
  await until(() => up(port));
  const previous = readFileSync(keyFile, "utf8").trim();
  writeFileSync(keyFile, "short");
  endpoint.sync();
  expect(await up(port)).toBe(false);
  writeFileSync(keyFile, previous + "-rotated");
  endpoint.sync();
  await until(() => up(port));
  const key = readFileSync(keyFile, "utf8").trim();
  expect(key.length).toBeGreaterThan(30);
  expect(statSync(keyFile).mode & 0o777).toBe(0o600);
  expect(readFileSync(store.path(""), "utf8")).not.toContain(key);

  for (const authorization of [undefined, "Bearer wrong", "Bearer " + previous, key])
    expect(
      (
        await fetch(url(port), {
          method: "POST",
          headers: authorization ? { authorization } : {},
          body: "{}",
        })
      ).status,
    ).toBe(401);
  expect((await fetch(url(port), { headers: { authorization: "Bearer " + key } })).status).toBe(405);
  expect(
    (
      await fetch(url(port).replace("/mcp", "/other"), {
        headers: { authorization: "Bearer " + key },
      })
    ).status,
  ).toBe(404);

  const rebound = await new Promise<number>((resolve, reject) =>
    request(url(port), {
      method: "POST",
      headers: {
        host: "attacker.example:" + port,
        authorization: "Bearer " + key,
      },
    })
      .on("response", (res) => resolve(res.statusCode ?? 0))
      .on("error", reject)
      .end("{}"),
  );
  expect(rebound).toBe(403);

  const c = await client(port, key);
  expect(c.getInstructions()).toContain("Use for shared docs.");
  const { tools } = await c.listTools();
  expect(tools.map((t) => t.name)).toEqual(["docs_echo"]);
  expect(tools[0].inputSchema.required).toEqual(["word"]);
  expect(await c.callTool({ name: "docs_echo", arguments: { word: "hello" } })).toEqual({
    content: [{ type: "text", text: "hello" }],
  });
  expect(await c.callTool({ name: "docs_echo", arguments: {} })).toMatchObject({
    isError: true,
  });
  expect(await c.callTool({ name: "local_echo", arguments: { word: "x" } })).toMatchObject({ isError: true });
  expect(rt.activity.some((a) => a.endsWith(" · Global · docs · echo succeeded via endpoint"))).toBe(true);
  expect(rt.activity.join("\n")).not.toContain(key);

  // Disabling a server takes effect on the next request.
  store.setDisabled("", docs, true);
  expect((await c.listTools()).tools).toEqual([]);
  expect(await c.callTool({ name: "docs_echo", arguments: { word: "x" } })).toMatchObject({ isError: true });

  // Removing the setting closes the endpoint.
  store.write("", { servers: [docs, paused], disabled: [] });
  endpoint.sync();
  await until(async () => !(await up(port)));
  expect(await up(port)).toBe(false);
});

it("follows the global tool mode unless the endpoint sets its own", async () => {
  const dir = mkdtempSync(join(tmpdir(), "endpoint-"));
  const store = new Store(dir);
  const rt = new ProxyRuntime(store);
  const endpoint = new Endpoint(rt, join(dir, "endpoint.key"));
  cleanup.push(
    () => rmSync(dir, { recursive: true, force: true }),
    () => rt.close(),
    () => endpoint.close(),
  );
  const [first, second] = [await fixture(), await fixture()];
  const port = await freePort();
  const servers = [
    definition.parse({ name: "docs", transport: "http", target: first }),
    definition.parse({ name: "notes", transport: "http", target: second }),
  ];
  store.write("", { servers, disabled: [], toolMode: "search", endpoint: { port } });
  rt.reconcile("", true);
  endpoint.sync();
  await until(() => up(port));
  const c = await client(port, readFileSync(join(dir, "endpoint.key"), "utf8").trim());
  const names = async () => (await c.listTools()).tools.map((t) => t.name).sort();
  expect(await names()).toEqual(["mcp_call", "mcp_search"]);
  expect((await c.listTools()).tools.every((t) => t._meta === undefined)).toBe(true);
  expect(await c.callTool({ name: "mcp_call", arguments: { name: "notes_echo", arguments: { word: "hi" } } })).toEqual({
    content: [{ type: "text", text: "hi" }],
  });
  expect(rt.activity[0]).toContain(" · Global · notes · echo succeeded via endpoint");

  store.write("", { servers, disabled: [], toolMode: "search", endpoint: { port, tools: "all" } });
  endpoint.sync();
  expect(await names()).toEqual(["docs_echo", "docs_erase", "notes_echo", "notes_erase"]);
  expect((await c.listTools()).tools.find((t) => t.name === "notes_erase")?._meta).toEqual({
    "paseo-mcp-proxy/server": "notes",
    "paseo-mcp-proxy/tool": "erase",
  });
  expect((await rt.session("", new Set())).tools.map((t) => t.name).sort()).toEqual(["mcp_call", "mcp_search"]);

  store.write("", { servers, disabled: [], endpoint: { port, tools: "search" } });
  expect(await names()).toEqual(["mcp_call", "mcp_search"]);
  expect((await rt.session("", new Set())).tools).toHaveLength(4);
});

it("serves group MCPs only for the groups the endpoint names", async () => {
  const dir = mkdtempSync(join(tmpdir(), "endpoint-"));
  const store = new Store(dir);
  const rt = new ProxyRuntime(store);
  const endpoint = new Endpoint(rt, join(dir, "endpoint.key"));
  cleanup.push(
    () => rmSync(dir, { recursive: true, force: true }),
    () => rt.close(),
    () => endpoint.close(),
  );
  const [first, second, third] = [await fixture(), await fixture(), await fixture()];
  const port = await freePort();
  const servers = [
    definition.parse({ name: "docs", transport: "http", target: first }),
    definition.parse({ name: "tracker", transport: "http", target: second, groups: ["work"] }),
    definition.parse({ name: "music", transport: "http", target: third, groups: ["personal"] }),
  ];
  store.write("", { servers, disabled: [], endpoint: { port } });
  rt.reconcile("", true);
  endpoint.sync();
  await until(() => up(port));
  const c = await client(port, readFileSync(join(dir, "endpoint.key"), "utf8").trim());
  const names = async () => (await c.listTools()).tools.map((t) => t.name).sort();
  expect(await names()).toEqual(["docs_echo", "docs_erase"]);

  store.write("", { servers, disabled: [], endpoint: { port, groups: ["Work"] } });
  expect(await names()).toEqual(["docs_echo", "docs_erase", "tracker_echo", "tracker_erase"]);
  expect(await c.callTool({ name: "tracker_echo", arguments: { word: "hi" } })).toEqual({
    content: [{ type: "text", text: "hi" }],
  });
  expect((await c.callTool({ name: "music_echo", arguments: { word: "hi" } })).isError).toBe(true);
  // Agents in no group still get only the MCPs for everyone.
  expect((await rt.session("", new Set())).tools.map((t) => t.name).sort()).toEqual(["docs_echo", "docs_erase"]);

  store.write("", { servers, disabled: [], endpoint: { port, groups: ["work", "personal"] } });
  expect(await names()).toHaveLength(6);
});

it("passes upstream results through unchanged while agent tools keep text", async () => {
  const dir = mkdtempSync(join(tmpdir(), "endpoint-"));
  const store = new Store(dir);
  const rt = new ProxyRuntime(store);
  const endpoint = new Endpoint(rt, join(dir, "endpoint.key"));
  cleanup.push(
    () => rmSync(dir, { recursive: true, force: true }),
    () => rt.close(),
    () => endpoint.close(),
  );
  const answer = {
    content: [
      { type: "text" as const, text: "Two pages found." },
      { type: "text" as const, text: "second block" },
    ],
    structuredContent: { pages: ["intro", "setup"], total: 2 },
  };
  const target = await fixture((mcp) =>
    mcp.registerTool(
      "lookup",
      { inputSchema: {}, outputSchema: { pages: z.array(z.string()), total: z.number() } },
      () => answer,
    ),
  );
  const port = await freePort();
  store.write("", {
    servers: [definition.parse({ name: "docs", transport: "http", target })],
    disabled: [],
    endpoint: { port },
  });
  rt.reconcile("", true);
  endpoint.sync();
  await until(() => up(port));
  const c = await client(port, readFileSync(join(dir, "endpoint.key"), "utf8").trim());
  await c.listTools();
  expect(await c.callTool({ name: "docs_lookup", arguments: {} })).toEqual(answer);
  expect(await c.callTool({ name: "docs_echo", arguments: { word: "hello" } })).toEqual({
    content: [{ type: "text", text: "hello" }],
  });

  const tool = (await rt.session("", new Set())).tools.find((t) => t.name === "docs_lookup")!;
  expect(await tool.execute({}, { signal: new AbortController().signal } as AgentToolContext)).toEqual({
    text: JSON.stringify(answer.content),
    structuredContent: answer.structuredContent,
    isError: false,
  });
});

it("retries a busy port on every sync, logs the streak once and comes up when it frees", async () => {
  const dir = mkdtempSync(join(tmpdir(), "endpoint-"));
  const store = new Store(dir);
  const rt = new ProxyRuntime(store);
  const endpoint = new Endpoint(rt, join(dir, "unused.key"));
  cleanup.push(
    () => rmSync(dir, { recursive: true, force: true }),
    () => rt.close(),
    () => endpoint.close(),
  );
  const busy = createServer((_req, res) => res.writeHead(418).end());
  await new Promise<void>((resolve) => busy.listen(0, "127.0.0.1", resolve));
  const port = (busy.address() as { port: number }).port;
  store.write("", { servers: [], disabled: [], endpoint: { port, keyFile: "client.key" } });
  const failures = () => rt.activity.filter((a) => a.endsWith("endpoint · Port " + port + " in use"));
  endpoint.sync();
  await until(async () => failures().length > 0);
  for (let i = 0; i < 3; i++) {
    endpoint.sync();
    await new Promise((r) => setTimeout(r, 30));
  }
  expect(await up(port)).toBe(true); // still the occupying server
  busy.closeAllConnections();
  await new Promise((resolve) => busy.close(resolve));
  expect(await up(port)).toBe(false);
  endpoint.sync();
  await until(() => up(port));
  expect(failures()).toHaveLength(1);
  expect(rt.activity[0]).toContain("endpoint · Listening again on " + url(port));
  expect(rt.activity.filter((a) => a.includes("Listening"))).toHaveLength(1);
  expect(statSync(join(dir, "plugins/lerenn/mcp-proxy/client.key")).isFile()).toBe(true);
});

it("reads the key only from a private regular file and never serves with an empty key", async () => {
  const dir = mkdtempSync(join(tmpdir(), "endpoint-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const created = join(dir, "new/endpoint.key");
  const key = endpointKey(created);
  expect(key).toHaveLength(43);
  expect(statSync(created).mode & 0o777).toBe(0o600);
  expect(statSync(join(dir, "new")).mode & 0o777).toBe(0o700);
  expect(endpointKey(created)).toBe(key);

  const file = join(dir, "client.key");
  const target = join(dir, "elsewhere.key");
  writeFileSync(target, "example-key-from-another-file\n", { mode: 0o600 });
  symlinkSync(target, file);
  expect(() => endpointKey(file)).toThrow(/symlink/);
  rmSync(file);
  writeFileSync(file, "example-key-readable-by-others\n");
  chmodSync(file, 0o644);
  expect(() => endpointKey(file)).toThrow(/chmod 600/);
  chmodSync(file, 0o600);
  expect(endpointKey(file)).toBe("example-key-readable-by-others");

  // An empty key would match a request without a bearer.
  writeFileSync(file, "\n");
  expect(() => endpointKey(file)).toThrow(/too short/);
  const store = new Store(dir);
  const rt = new ProxyRuntime(store);
  const endpoint = new Endpoint(rt, file);
  cleanup.push(
    () => rt.close(),
    () => endpoint.close(),
  );
  const port = await freePort();
  store.write("", { servers: [], disabled: [], endpoint: { port } });
  endpoint.sync();
  await new Promise((r) => setTimeout(r, 100));
  expect(await up(port)).toBe(false);
  expect(rt.activity[0]).toContain("endpoint · ");
  expect(rt.activity[0]).toContain("too short");
});

async function slowSetup(limit?: number) {
  const target = await fixture((mcp) =>
    mcp.registerTool("export", { inputSchema: { ms: z.number() } }, async ({ ms }) => {
      await new Promise((r) => setTimeout(r, ms));
      return { content: [{ type: "text", text: "exported" }] };
    }),
  );
  const dir = mkdtempSync(join(tmpdir(), "limit-"));
  const store = new Store(dir);
  const rt = new ProxyRuntime(store);
  cleanup.push(
    () => rmSync(dir, { recursive: true, force: true }),
    () => rt.close(),
  );
  const d = definition.parse({ name: "desk", transport: "http", target, ...(limit ? { timeoutSeconds: limit } : {}) });
  store.write("", { servers: [d], disabled: [] });
  await rt.ready("");
  return { rt, store, d, dir };
}

it("ends a call at the MCP's own limit and says so, from mcp_call, a direct tool and the endpoint", async () => {
  const { rt, store, d, dir } = await slowSetup(1);
  const context = { signal: new AbortController().signal } as AgentToolContext;
  const port = await freePort();
  store.write("", { servers: [d], disabled: [], endpoint: { port } });
  const keyFile = join(dir, "endpoint.key");
  const endpoint = new Endpoint(rt, keyFile);
  cleanup.push(() => endpoint.close());
  endpoint.sync();
  await until(() => up(port));
  const local = await client(port, endpointKey(keyFile));
  const direct = (await rt.session("", new Set(), "", "all")).tools.find((t) => t.name === "desk_export")!;
  const call = (await rt.session("", new Set(), "", "search")).tools.find((t) => t.name === "mcp_call")!;
  const slow = { name: "desk_export", arguments: { ms: 4000 } };
  const [one, two, three] = await Promise.all([
    call.execute(slow, context),
    direct.execute(slow.arguments, context),
    local.callTool(slow),
  ]);
  const said = /^No answer from desk after 1 s, so MCP Proxy stopped waiting\..*may still have gone through/;
  for (const result of [one, two]) {
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(said);
    expect(result.text).toContain("timeoutSeconds");
  }
  expect(three.isError).toBe(true);
  expect((three.content as { text: string }[])[0].text).toMatch(said);
  expect(rt.activity.filter((a) => a.includes("export timed out after 1 s"))).toHaveLength(3);
  // The connection survives, and a call inside the limit still works.
  expect((await direct.execute({ ms: 200 }, context)).text).toContain("exported");
});

it("gives calls 5 minutes by default, and a cancelled call is not called a timeout", async () => {
  const { rt } = await slowSetup();
  const [c] = rt.connections.values();
  const spy = vi.spyOn(c.client!, "callTool");
  const stop = new AbortController();
  const pending = rt.invoke("", c, "export", { ms: 4000 }, stop.signal);
  setTimeout(() => stop.abort(), 50);
  expect((await pending).text).toBe("MCP call failed or cancelled.");
  expect(callLimit).toBe(300);
  expect(spy.mock.calls[0][2]).toMatchObject({ timeout: 300_000 });
});

it("keeps the sign-in and old approvals when a limit is set or absent", async () => {
  const { store, d } = await slowSetup();
  expect(d).not.toHaveProperty("timeoutSeconds");
  expect(store.endpoint("", { ...d, timeoutSeconds: 120 })).toBe(store.endpoint("", d));
  // Paseo itself ends a tool call after 10 minutes.
  for (const bad of [0, 1.5, 541]) expect(definition.safeParse({ ...d, timeoutSeconds: bad }).success).toBe(false);
});

it("passes on the server's own error message when it refuses a call", async () => {
  const target = await fixture((mcp) => {
    mcp.registerTool("export", { inputSchema: {} }, () => ({ content: [] }));
    mcp.server.setRequestHandler(CallToolRequestSchema, () => {
      throw new McpError(-32602, "Only queues you own can be exported.");
    });
  });
  const dir = mkdtempSync(join(tmpdir(), "refused-"));
  const store = new Store(dir);
  const rt = new ProxyRuntime(store);
  cleanup.push(
    () => rmSync(dir, { recursive: true, force: true }),
    () => rt.close(),
  );
  store.write("", { servers: [definition.parse({ name: "desk", transport: "http", target })], disabled: [] });
  await rt.ready("");
  const [c] = rt.connections.values();
  const result = await rt.invoke("", c, "export", {}, new AbortController().signal);
  expect(result.isError).toBe(true);
  expect(result.text).toContain("Only queues you own can be exported.");
  // Activity never holds what a server said.
  expect(rt.activity.join("\n")).not.toContain("queues you own");
});
