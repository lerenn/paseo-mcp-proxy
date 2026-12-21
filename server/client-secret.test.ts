import { afterEach, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { Store, digest } from "./store";
import { change, definition, type Definition } from "../shared/contracts";

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const fn of cleanup.reverse()) await fn();
  cleanup.length = 0;
});
const tokens = { access_token: "example-access", token_type: "Bearer", refresh_token: "example-refresh" };
const slack = definition.parse({
  name: "example-slack",
  transport: "http",
  target: "https://acme.example/mcp",
  auth: "oauth",
  oauthClient: { id: "T000", port: 43127 },
});
const privateFile = (dir: string) => join(dir, "plugin-data/lerenn/paseo-mcp-proxy/private.json");
// The plugin with its change RPC, as the MCP Proxy screen and mcp_proxy_save call it.
function home() {
  const dir = mkdtempSync(join(tmpdir(), "client-secret-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
async function plugin(dir = home()) {
  const { default: contribute } = await import("../index.server");
  const handlers = new Map<unknown, Function>();
  const previous = process.env.PASEO_HOME;
  process.env.PASEO_HOME = dir;
  try {
    cleanup.push(
      contribute({
        addHook() {},
        handle(contract: unknown, fn: Function) {
          handlers.set(contract, fn);
        },
      } as unknown as PluginServerContext),
    );
  } finally {
    if (previous === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previous;
  }
  const ctx = { paseo: { projects: { list: async () => ({ projects: [] }) } } };
  const save = (server: Definition, prev?: Definition, extra: Record<string, unknown> = {}) =>
    handlers.get(change)!(
      change.input.parse({
        action: "save",
        scope: "",
        name: server.name,
        id: prev ? digest("", prev) : undefined,
        server,
        ...extra,
      }),
      ctx,
    );
  return { dir, save };
}

it("keeps a manual client's secret when a setting that doesn't identify the client changes, and drops the tokens", async () => {
  const { dir, save } = await plugin();
  await save(slack, undefined, { clientSecret: "example-secret" });
  let store = new Store(dir);
  store.secret("", slack).tokens = tokens;
  store.persist();
  const moved = { ...slack, transport: "auto" as const, oauthClient: { id: "T000", port: 43128 } };
  await save(moved, slack);
  store = new Store(dir);
  expect(store.clientSecret("", moved)).toBe("example-secret");
  expect(store.secret("", moved).tokens).toBeUndefined();
  expect(readFileSync(privateFile(dir), "utf8")).not.toContain("example-refresh");
  // The form leaves the secret blank to keep it.
  await save({ ...moved, displayName: "Example Slack" }, moved, { clientSecret: undefined });
  expect(new Store(dir).clientSecret("", { ...moved, displayName: "Example Slack" })).toBe("example-secret");
});

it("keeps the sign-in and the secret when only who gets the MCP changes", () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-proxy-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  store.secret("", slack).tokens = tokens;
  store.setClientSecret("", slack, "example-secret");
  store.secret("", slack).tokens = tokens;
  const work = { ...slack, groups: ["work"] };
  store.replace("", slack, work);
  expect(store.secret("", work).tokens).toEqual(tokens);
  expect(store.clientSecret("", work)).toBe("example-secret");
  const everyone = { ...work, groups: undefined };
  store.replace("", work, everyone);
  expect(new Store(dir).secret("", everyone).tokens).toEqual(tokens);
});

it("drops the secret and the tokens when the client ID or target changes", async () => {
  const { dir, save } = await plugin();
  await save(slack, undefined, { clientSecret: "example-secret" });
  const other = { ...slack, oauthClient: { id: "U000", port: 43127 } };
  await save(other, slack);
  expect(new Store(dir).clientSecret("", other)).toBeUndefined();
  const elsewhere = { ...other, target: "https://other.acme.example/mcp", oauthClient: { id: "T000", port: 43127 } };
  await save(elsewhere, other);
  expect(new Store(dir).clientSecret("", elsewhere)).toBeUndefined();
  expect(readFileSync(privateFile(dir), "utf8")).not.toContain("example-secret");
});

it("keeps a stored API key across a header change", async () => {
  const { dir, save } = await plugin();
  const keyed = definition.parse({
    name: "acme-docs",
    transport: "http",
    target: "https://acme.example/docs",
    auth: "key",
  });
  await save(keyed, undefined, { key: "example-key" });
  const renamed = { ...keyed, header: "X-Api-Key" };
  await save(renamed, keyed);
  expect(new Store(dir).apiKey("", renamed)).toBe("example-key");
});

it("migrates a secret stored with the whole definition", async () => {
  const dir = home();
  // State as earlier versions wrote it: the client secret next to the tokens.
  const old = new Store(dir);
  old.write("", { servers: [slack], disabled: [] });
  old.persist();
  const state = JSON.parse(readFileSync(privateFile(dir), "utf8"));
  delete state.credentials;
  state.secrets[old.endpoint("", slack)] = { clientSecret: "example-secret", tokens };
  writeFileSync(privateFile(dir), JSON.stringify(state), { mode: 0o600 });
  expect(new Store(dir).clientSecret("", slack)).toBe("example-secret");

  writeFileSync(privateFile(dir), JSON.stringify(state), { mode: 0o600 });
  const { save } = await plugin(dir);
  const moved = { ...slack, oauthClient: { id: "T000", port: 43128 } };
  await save(moved, slack);
  expect(new Store(dir).clientSecret("", moved)).toBe("example-secret");
  expect(new Store(dir).secret("", moved).tokens).toBeUndefined();
  expect(readFileSync(privateFile(dir), "utf8")).not.toContain("example-refresh");
});

it("keeps the client secret and drops the tokens when scopes or authorize parameters change", async () => {
  const { dir, save } = await plugin();
  const scoped = { ...slack, oauthClient: { id: "T000", port: 43127, scopes: ["docs:read"] } };
  await save(scoped, undefined, { clientSecret: "example-secret" });
  let store = new Store(dir);
  store.secret("", scoped).tokens = tokens;
  store.persist();
  const wider = {
    ...scoped,
    oauthClient: { ...scoped.oauthClient, scopes: ["docs:read", "docs:write"], authorizeParams: { team: "T000" } },
  };
  await save(wider, scoped);
  store = new Store(dir);
  expect(store.clientSecret("", wider)).toBe("example-secret");
  expect(store.secret("", wider).tokens).toBeUndefined();
  expect(readFileSync(privateFile(dir), "utf8")).not.toContain("example-refresh");
});
