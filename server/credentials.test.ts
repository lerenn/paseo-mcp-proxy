import { afterEach, expect, it } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { Store } from "./store";
import { ProxyRuntime } from "./proxy";
import { environment } from "./environment";
import { Login } from "./oauth";
import { auth } from "@modelcontextprotocol/sdk/client/auth.js";
import { definition } from "../shared/contracts";

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const fn of cleanup.reverse()) await fn();
  cleanup.length = 0;
});
function temp() {
  const dir = mkdtempSync(join(tmpdir(), "credentials-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
async function listen(handler: Parameters<typeof createServer>[1]) {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  if (typeof address !== "object" || !address) throw Error();
  return "http://127.0.0.1:" + address.port;
}
// Another origin that records everything it receives.
async function elsewhere() {
  const seen: string[] = [];
  const origin = await listen(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    seen.push(JSON.stringify(req.headers) + "\n" + body);
    res.writeHead(500).end();
  });
  return { origin, seen };
}
const privateFile = (home: string) => join(home, "plugin-data/lerenn/paseo-mcp-proxy/private.json");

it("refuses a symlinked or readable private store", () => {
  const home = temp();
  new Store(home);
  const target = join(home, "elsewhere.json");
  writeFileSync(target, "{}", { mode: 0o600 });
  symlinkSync(target, privateFile(home));
  expect(() => new Store(home)).toThrow(/symlink/);
  rmSync(privateFile(home));
  writeFileSync(privateFile(home), "{}", { mode: 0o644 });
  chmodSync(privateFile(home), 0o644);
  expect(() => new Store(home)).toThrow(/chmod 600/);
  chmodSync(privateFile(home), 0o600);
  expect(() => new Store(home)).not.toThrow();
});

it("refuses a symlinked or readable .env", () => {
  const dir = temp();
  const file = join(dir, ".env");
  const target = join(dir, "values");
  writeFileSync(target, "EXAMPLE_TOKEN=example-value", { mode: 0o600 });
  const d = definition.parse({ name: "acme", transport: "http", target: "https://acme.example/${EXAMPLE_TOKEN}" });
  symlinkSync(target, file);
  expect(() => environment(file).resolve(d)).toThrow(/symlink/);
  rmSync(file);
  writeFileSync(file, "EXAMPLE_TOKEN=example-value");
  chmodSync(file, 0o644);
  expect(() => environment(file).resolve(d)).toThrow(/chmod 600/);
  chmodSync(file, 0o600);
  expect(environment(file).resolve(d).server.target).toBe("https://acme.example/example-value");
});

it("keeps a configured key header on its own origin across a 307", async () => {
  const other = await elsewhere();
  let keyed = 0;
  const target = await listen((req, res) => {
    if (req.headers["x-api-key"] === "example-key") keyed++;
    res.writeHead(307, { location: other.origin + req.url }).end();
  });
  const home = temp();
  const store = new Store(home);
  const rt = new ProxyRuntime(store);
  cleanup.push(() => rt.close());
  const d = definition.parse({ name: "acme", transport: "http", target, auth: "key", header: "X-Api-Key" });
  store.secret("", d).key = "example-key";
  store.write("", { servers: [d], disabled: [] });
  await rt.session("", new Set());
  expect(keyed).toBeGreaterThan(0);
  expect(other.seen.join("\n")).not.toContain("example-key");
});

it("keeps the authorization code and refresh token on the token endpoint's origin across a 307", async () => {
  const other = await elsewhere();
  const sent: string[] = [];
  let origin = "";
  origin = await listen(async (req, res) => {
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
    else if (req.url === "/token" && sent.push(body)) res.writeHead(307, { location: other.origin + "/token" }).end();
    else res.writeHead(401, { "www-authenticate": "Bearer" }).end();
  });
  const secret: ConstructorParameters<typeof Login>[0] = {};
  const login = new Login(secret, () => {});
  cleanup.push(() => login.close());
  const page = new URL(await login.begin(origin, () => {}));
  const callback = page.searchParams.get("redirect_uri") + "?code=example-code&state=" + page.searchParams.get("state");
  expect(await login.finish(callback)).toBe(false);
  secret.tokens = { access_token: "old", token_type: "Bearer", refresh_token: "example-refresh" };
  await auth(login, { serverUrl: origin }).catch(() => {});
  expect(sent.join("\n")).toMatch(/example-code[^]*example-refresh/);
  expect(other.seen.join("\n")).not.toMatch(/example-code|example-refresh/);
});

it("creates a private store readable only by the daemon user", () => {
  const home = temp();
  mkdirSync(join(home, "plugin-data"), { recursive: true });
  const store = new Store(home);
  store.persist();
  expect(statSync(privateFile(home)).mode & 0o777).toBe(0o600);
});
