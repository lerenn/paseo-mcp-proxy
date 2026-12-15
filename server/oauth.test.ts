import { afterEach, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { Store } from "./store";
import { Login } from "./oauth";
import { definition } from "../shared/contracts";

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
async function freePort() {
  const temp = createServer();
  const port = Number(new URL(await listen(temp)).port);
  await new Promise<void>((resolve) => temp.close(() => resolve()));
  return port;
}
// A provider with a pre-registered app that advertises broader scopes than the client asks for.
async function provider() {
  const forms: URLSearchParams[] = [];
  let origin = "";
  origin = await listen(
    createServer(async (req, res) => {
      res.setHeader("content-type", "application/json");
      let body = "";
      for await (const part of req) body += part;
      if (req.url?.includes("oauth-protected-resource"))
        res.end(JSON.stringify({ resource: origin, authorization_servers: [origin], scopes_supported: ["admin"] }));
      else if (req.url?.includes("well-known"))
        res.end(
          JSON.stringify({
            issuer: origin,
            authorization_endpoint: origin + "/authorize",
            token_endpoint: origin + "/token",
            token_endpoint_auth_methods_supported: ["none"],
            response_types_supported: ["code"],
            code_challenge_methods_supported: ["S256"],
          }),
        );
      else if (req.url === "/token") {
        forms.push(new URLSearchParams(body));
        res.end(JSON.stringify({ access_token: "token", token_type: "Bearer", scope: "docs:read docs:write" }));
      } else res.writeHead(401, { "www-authenticate": "Bearer" }).end();
    }),
  );
  return { origin, forms };
}
function login(d: ReturnType<typeof definition.parse>) {
  const dir = mkdtempSync(join(tmpdir(), "oauth-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  const l = new Login(store.secret("", d), () => store.persist(), d.oauthClient);
  cleanup.push(() => l.close());
  return l;
}

it("sends configured scopes and extra parameters on authorize", async () => {
  const { origin, forms } = await provider();
  const d = definition.parse({
    name: "acme",
    transport: "http",
    target: origin,
    auth: "oauth",
    oauthClient: {
      id: "acme-client",
      port: await freePort(),
      scopes: ["docs:read", "docs:write"],
      authorizeParams: { team: "T000EXAMPLE", user_scope: "docs:read,search:read" },
    },
  });
  const l = login(d);
  const url = new URL(await l.begin(origin, () => {}));
  expect(url.origin + url.pathname).toBe(origin + "/authorize");
  // Configured scopes replace the server's scopes_supported.
  expect(url.searchParams.get("scope")).toBe("docs:read docs:write");
  expect(url.searchParams.get("team")).toBe("T000EXAMPLE");
  expect(url.searchParams.get("user_scope")).toBe("docs:read,search:read");
  expect(url.searchParams.get("client_id")).toBe("acme-client");
  expect(url.searchParams.get("code_challenge_method")).toBe("S256");
  const callback = url.searchParams.get("redirect_uri") + "?code=ok&state=" + url.searchParams.get("state");
  expect(await (await fetch(callback)).text()).toContain("Connected");
  expect(l.tokens()?.access_token).toBe("token");
  // The code exchange carries no scope (RFC 6749 4.1.3), and no extra parameters.
  expect(forms).toHaveLength(1);
  expect(forms[0].get("grant_type")).toBe("authorization_code");
  expect(forms[0].get("scope")).toBeNull();
  expect(forms[0].get("team")).toBeNull();
});

it("keeps the server's scopes when none are configured", async () => {
  const { origin } = await provider();
  const d = definition.parse({
    name: "acme",
    transport: "http",
    target: origin,
    auth: "oauth",
    oauthClient: { id: "acme-client", port: await freePort() },
  });
  const url = new URL(await login(d).begin(origin, () => {}));
  expect(url.searchParams.get("scope")).toBe("admin");
});

it("rejects parameters the sign-in flow owns and malformed scopes", () => {
  const base = { name: "acme", transport: "http", target: "https://mcp.example.com", auth: "oauth" };
  const parse = (oauthClient: object) =>
    definition.safeParse({ ...base, oauthClient: { id: "acme-client", port: 43127, ...oauthClient } }).success;
  for (const key of [
    "client_id",
    "redirect_uri",
    "state",
    "response_type",
    "scope",
    "resource",
    "code_challenge",
    "code_challenge_method",
  ])
    expect(parse({ authorizeParams: { [key]: "x" } })).toBe(false);
  expect(parse({ authorizeParams: { "bad key": "x" } })).toBe(false);
  expect(parse({ scopes: ["docs:read docs:write"] })).toBe(false);
  expect(parse({ scopes: ['docs"read'] })).toBe(false);
  expect(parse({ scopes: ["docs:read"], authorizeParams: { team: "T000EXAMPLE", prompt: "consent" } })).toBe(true);
});
