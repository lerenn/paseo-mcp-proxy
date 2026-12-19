import { afterEach, expect, it, vi } from "vitest";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { ProxyClient } from "./client";

const tool = (name: string, type = "integer", id?: string): Tool => ({
  name,
  inputSchema: { type: "object" },
  outputSchema: {
    type: "object",
    ...(id && { $id: id }),
    properties: { [name]: { type } },
    required: [name],
  },
});

async function fixture(list: (cursor?: string) => { tools: Tool[]; nextCursor?: string }) {
  const client = new ProxyClient();
  const server = new Server({ name: "fixture", version: "1" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, ({ params }) => structuredClone(list(params?.cursor)));
  server.setRequestHandler(CallToolRequestSchema, ({ params }) => ({
    content: [],
    ...(params.arguments && { structuredContent: params.arguments }),
  }));
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  return client;
}

afterEach(() => {
  vi.restoreAllMocks();
});

it("reuses validators across fresh tool lists instead of compiling every minute", async () => {
  const tools = Array.from({ length: 30 }, (_, i) => tool("field" + i));
  const client = await fixture(() => ({ tools }));
  try {
    const compile = vi.spyOn(AjvJsonSchemaValidator.prototype, "getValidator");
    for (let i = 0; i < 120; i++) await client.listTools();
    expect(compile).toHaveBeenCalledTimes(30);
  } finally {
    await client.close();
  }
});

it("uses the current output schema even when the server reuses its $id", async () => {
  let type = "integer";
  const client = await fixture(() => ({ tools: [tool("id", type, "https://example.test/output")] }));
  try {
    await client.listTools();
    const call = (id: unknown) => client.callTool({ name: "id", arguments: { id } });
    await expect(call(5)).resolves.toMatchObject({ structuredContent: { id: 5 } });
    type = "string";
    await client.listTools();
    await expect(call(5)).rejects.toThrow(/output schema/);
    await expect(call("new")).resolves.toMatchObject({ structuredContent: { id: "new" } });
    await expect(client.callTool({ name: "id" })).rejects.toThrow(/structured content/);
  } finally {
    await client.close();
  }
});

it("validates tools on both pages and drops obsolete tool metadata on refresh", async () => {
  let paginated = true;
  const client = await fixture((cursor) =>
    paginated && !cursor ? { tools: [tool("first")], nextCursor: "next" } : { tools: [tool("last")] },
  );
  try {
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(["first", "last"]);
    for (const name of ["first", "last"]) {
      await expect(client.callTool({ name, arguments: { [name]: false } })).rejects.toThrow(/output schema/);
      await expect(client.callTool({ name, arguments: { [name]: 1 } })).resolves.toMatchObject({ content: [] });
    }
    paginated = false;
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(["last"]);
  } finally {
    await client.close();
  }
});

it("evicts old schemas during churn and retains recently used ones", async () => {
  let name = "field0";
  const client = await fixture(() => ({ tools: [tool(name)] }));
  try {
    const compile = vi.spyOn(AjvJsonSchemaValidator.prototype, "getValidator");
    for (let i = 0; i < 128; i++) {
      name = "field" + i;
      await client.listTools();
    }
    for (name of ["field0", "new", "field0", "field1"]) await client.listTools();
    expect(compile).toHaveBeenCalledTimes(130);
    await expect(client.callTool({ name, arguments: { field1: "wrong" } })).rejects.toThrow(/output schema/);
  } finally {
    await client.close();
  }
});

it("rejects a repeated cursor instead of retaining an endless list", async () => {
  const client = await fixture(() => ({ tools: [tool("x")], nextCursor: "loop" }));
  try {
    await expect(client.listTools()).rejects.toThrow(/cursor/);
  } finally {
    await client.close();
  }
});
