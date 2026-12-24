import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { dirname, resolve } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { AgentToolContext } from "@getpaseo/plugin/server";
import type { ProxyRuntime } from "./proxy";
import { createPrivate, readPrivate } from "./private";
import { groupName, type Group } from "../shared/contracts";

// Reads the bearer key, creating a random one readable only by the daemon user on first use.
export function endpointKey(file: string) {
  let text = readPrivate(file, 4096);
  if (text === undefined) {
    try {
      createPrivate(file, randomBytes(32).toString("base64url") + "\n");
    } catch (e) {
      // Another start created it first.
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    text = readPrivate(file, 4096) ?? "";
  }
  const key = text.trim();
  // An empty key would match a request without a bearer.
  if (key.length < 16) throw Error(file + " holds a key that is too short. Use at least 16 characters.");
  return key;
}

// The JSON Schema of a tool's input, made once: the proxy keeps the same input until its MCP lists its tools again.
const schemas = new WeakMap<z.ZodType, { type: "object" }>();
function schemaOf(input: z.ZodType) {
  let schema = schemas.get(input);
  if (!schema) schemas.set(input, (schema = z.toJSONSchema(input) as { type: "object" }));
  return schema;
}

// Serves the effective global MCPs, plus those of the chosen groups, to local clients through the agent tool call path.
export class Endpoint {
  private listener?: ReturnType<typeof createServer>;
  private current = "";
  private activeKey?: Buffer;
  // Settings whose last start failed, so a retry streak logs once.
  private failed = "";
  constructor(
    private rt: ProxyRuntime,
    private defaultKeyFile: string,
  ) {}
  sync() {
    let settings: { port: number; keyFile?: string } | undefined;
    try {
      settings = this.rt.store.load("").endpoint;
    } catch {
      this.close();
      return;
    }
    const keyFile = settings && resolve(dirname(this.rt.store.path("")), settings.keyFile ?? this.defaultKeyFile);
    const next = settings ? JSON.stringify([settings.port, keyFile]) : "";
    if (!settings || !keyFile) {
      this.close();
      this.failed = "";
      return;
    }
    const port = settings.port;
    let key: Buffer;
    try {
      key = Buffer.from(endpointKey(keyFile));
    } catch (error) {
      this.close();
      if (this.failed === "key:" + next) return;
      this.failed = "key:" + next;
      this.rt.log(
        "",
        "endpoint",
        "Cannot use the key file: " + (error instanceof Error ? error.message : String(error)),
      );
      return;
    }
    if (next === this.current && this.activeKey?.equals(key)) return;
    this.close();
    this.current = next;
    this.activeKey = key;
    const listener = (this.listener = createServer((req, res) => {
      void this.handle(req, res, key, port).catch(() => {
        if (!res.headersSent) res.writeHead(500).end();
      });
    }));
    // A busy port is retried on every sync until it frees up, e.g. after a restart race.
    listener.once("error", (error: NodeJS.ErrnoException) => {
      if (this.failed !== next)
        this.rt.log(
          "",
          "endpoint",
          error.code === "EADDRINUSE" ? "Port " + port + " in use" : "Cannot listen on port " + port,
        );
      this.failed = next;
      if (this.listener === listener) this.close();
    });
    listener.listen(port, "127.0.0.1", () => {
      this.rt.log("", "endpoint", (this.failed === next ? "Listening again on " : "Listening on ") + url(port));
      this.failed = "";
    });
  }
  private async handle(req: IncomingMessage, res: ServerResponse, key: Buffer, port: number) {
    const given = Buffer.from(/^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1] ?? "");
    if (given.length !== key.length || !timingSafeEqual(given, key)) {
      res.writeHead(401, { "WWW-Authenticate": "Bearer" }).end();
      return;
    }
    if (new URL(req.url ?? "/", "http://127.0.0.1").pathname !== "/mcp") {
      res.writeHead(404).end();
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405, { Allow: "POST" }).end();
      return;
    }
    // Stateless: each request lists the tools current at that moment.
    let settings;
    try {
      settings = this.rt.store.load("").endpoint;
    } catch {}
    const groups = this.groups(settings?.groups ?? []);
    const { tools, instructions } = await this.rt.session("", new Set(), "endpoint", settings?.tools, groups);
    const mcp = new Server(
      { name: "paseo-mcp-proxy", version: "1" },
      { capabilities: { tools: {} }, ...(instructions.length ? { instructions: instructions.join("\n\n") } : {}) },
    );
    // Lets clients group tools by MCP without parsing names; mcp_search and mcp_call have no origin.
    const origins = new Map(this.rt.available("", groups).map((m) => [m.name, m]));
    mcp.setRequestHandler(ListToolsRequestSchema, () => ({
      tools: tools.map((t) => {
        const origin = origins.get(t.name);
        return {
          name: t.name,
          description: t.description,
          inputSchema: schemaOf(t.input),
          ...(origin
            ? { _meta: { "paseo-mcp-proxy/server": origin.mcp, "paseo-mcp-proxy/tool": origin.tool.name } }
            : {}),
        };
      }),
    }));
    mcp.setRequestHandler(CallToolRequestSchema, async ({ params }, extra) => {
      const tool = tools.find((t) => t.name === params.name);
      if (!tool) return { isError: true, content: [{ type: "text", text: "MCP tool unavailable." }] };
      const input = tool.input.safeParse(params.arguments ?? {});
      if (!input.success) return { isError: true, content: [{ type: "text", text: input.error.message }] };
      const result = await tool.execute(input.data, { signal: extra.signal } as AgentToolContext);
      const upstream = this.rt.upstream.get(result);
      if (upstream) return upstream;
      return {
        content: [{ type: "text", text: result.text ?? "" }],
        ...(result.structuredContent ? { structuredContent: result.structuredContent } : {}),
        isError: !!result.isError,
      };
    });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
      enableDnsRebindingProtection: true,
      allowedHosts: ["127.0.0.1:" + port, "localhost:" + port],
    });
    res.on("close", () => {
      void transport.close();
      void mcp.close();
    });
    await mcp.connect(transport);
    await transport.handleRequest(req, res);
  }
  // Accepts a group's ID or its name, e.g. "work" or "Work".
  private groups(wanted: string[]) {
    if (!wanted.length) return [];
    let groups: Group[] = [];
    try {
      groups = this.rt.store.groups();
    } catch {}
    const keys = new Set(wanted.map((w) => w.toLowerCase()));
    return groups
      .filter((g) => keys.has(g.name.toLowerCase()) || keys.has(groupName(g).toLowerCase()))
      .map((g) => g.name);
  }
  close() {
    this.listener?.closeAllConnections();
    this.listener?.close();
    this.listener = undefined;
    this.activeKey = undefined;
    this.current = "";
  }
}

export const url = (port: number) => "http://127.0.0.1:" + port + "/mcp";
