import { afterEach, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { Store } from "./store";
import { Callbacks, Login } from "./oauth";
import { config, definition, loopbackBinding, type OAuthCallback } from "../shared/contracts";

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

it("uses an exact loopback redirect URI verbatim and listens on its port and path", async () => {
  const { origin, forms } = await provider();
  const redirectUri = "http://127.0.0.1:" + (await freePort()) + "/oauth/callback";
  const d = definition.parse({
    name: "acme",
    transport: "http",
    target: origin,
    auth: "oauth",
    oauthClient: { id: "acme-client", redirectUri },
  });
  const l = login(d);
  const url = new URL(await l.begin(origin, () => {}));
  expect(url.searchParams.get("redirect_uri")).toBe(redirectUri);
  const query = "?code=ok&state=" + url.searchParams.get("state");
  expect((await fetch(redirectUri.replace("/oauth/callback", "/callback") + query)).status).toBe(400);
  expect(await (await fetch(redirectUri + query)).text()).toContain("Connected");
  expect(forms[0].get("redirect_uri")).toBe(redirectUri);
});

it("finishes an exact non-loopback redirect URI from a pasted callback", async () => {
  const { origin, forms } = await provider();
  const redirectUri = "https://dev-box.example.ts.net/oauth/callback";
  const d = definition.parse({
    name: "acme",
    transport: "http",
    target: origin,
    auth: "oauth",
    oauthClient: { id: "acme-client", redirectUri, port: Number(new URL(origin).port) },
  });
  const l = login(d);
  const url = new URL(await l.begin(origin, () => {}));
  expect(url.searchParams.get("redirect_uri")).toBe(redirectUri);
  const query = "?code=ok&state=" + url.searchParams.get("state");
  await expect(l.finish("https://dev-box.example.ts.net/callback" + query)).rejects.toThrow(
    "isn't this sign-in's callback",
  );
  expect(await l.finish(redirectUri + query)).toBe(true);
  expect(forms[0].get("redirect_uri")).toBe(redirectUri);
});

it("validates redirect URIs and finds where a loopback one binds", () => {
  const base = { name: "acme", transport: "http", target: "https://mcp.example.com", auth: "oauth" };
  const parse = (oauthClient: object) =>
    definition.safeParse({ ...base, oauthClient: { id: "acme-client", ...oauthClient } }).success;
  // Neither is needed when the shared callback covers the app's redirect; without it, sign-in says what's missing.
  expect(parse({})).toBe(true);
  expect(parse({ redirectUri: "http://user:pw@127.0.0.1:8090/cb" })).toBe(false);
  expect(parse({ redirectUri: "ftp://127.0.0.1/cb" })).toBe(false);
  expect(parse({ redirectUri: "http://127.0.0.1:8090/cb#x" })).toBe(false);
  expect(parse({ redirectUri: "http://127.0.0.1:8090/oauth/callback" })).toBe(true);
  expect(loopbackBinding("http://127.0.0.1:8090/oauth/callback")).toEqual({ host: "127.0.0.1", port: 8090 });
  expect(loopbackBinding("http://localhost/cb")).toEqual({ host: "127.0.0.1", port: 80 });
  expect(loopbackBinding("http://[::1]:8090/cb")).toEqual({ host: "::1", port: 8090 });
  expect(loopbackBinding("https://127.0.0.1:8090/cb")).toBeUndefined();
  expect(loopbackBinding("https://dev-box.example.ts.net/oauth/callback")).toBeUndefined();
});

// A manual client whose redirectUri sits under the shared callback, and one plain sign-in on the shared callback.
async function shared(c: OAuthCallback, redirectUri: string) {
  const { origin, forms } = await provider();
  const callbacks = new Callbacks(() => c);
  const make = (oauthClient: object) => {
    const d = definition.parse({
      name: "example-slack",
      transport: "http",
      target: origin,
      auth: "oauth",
      oauthClient,
    });
    const dir = mkdtempSync(join(tmpdir(), "oauth-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = new Store(dir);
    const l = new Login(store.secret("", d), () => store.persist(), d.oauthClient, undefined, callbacks);
    cleanup.push(() => l.close());
    return l;
  };
  return { origin, forms, slack: make({ id: "T000", redirectUri }), other: make({ id: "U000", port: 43127 }) };
}

it("finishes a manual client's redirectUri under the shared callback through the shared listener", async () => {
  const port = await freePort();
  const base = "http://127.0.0.1:" + port + "/oauth/callback";
  const c = config.parse({ oauthCallback: { url: base, port } }).oauthCallback!;
  const redirectUri = base + "/example-slack";
  const { origin, forms, slack, other } = await shared(c, redirectUri);
  // Another sign-in keeps the shared listener open; the sub-path answers only while its own sign-in waits.
  const first = new URL(await other.begin(origin, () => {}));
  expect(first.searchParams.get("redirect_uri")).toBe(base);
  expect((await fetch(redirectUri + "?code=ok&state=x")).status).toBe(404);
  const url = new URL(await slack.begin(origin, () => {}));
  expect(url.searchParams.get("redirect_uri")).toBe(redirectUri);
  const query = "?code=ok&state=" + url.searchParams.get("state");
  for (const path of ["/oauth/callback/other", "/oauth/callback/example-slack/x", "/other", "/"])
    expect((await fetch("http://127.0.0.1:" + port + path + query)).status).toBe(404);
  // The plain callback path does not finish a sign-in that registered the sub-path.
  expect((await fetch(base + query)).status).toBe(400);
  expect(await (await fetch(redirectUri + query)).text()).toContain("Connected");
  expect(forms[0].get("redirect_uri")).toBe(redirectUri);
  expect((await fetch(redirectUri + query)).status).toBe(404);
  // The plain sign-in still finishes on the shared path.
  expect(await (await fetch(base + "?code=ok&state=" + first.searchParams.get("state"))).text()).toContain("Connected");
});

it("maps a redirectUri under a proxied shared callback to the listener's path", async () => {
  const port = await freePort();
  const c = config.parse({
    oauthCallback: { url: "https://proxy.example:8447/oauth/callback", port, path: "/" },
  }).oauthCallback!;
  const redirectUri = "https://proxy.example:8447/oauth/callback/example-slack";
  const { origin, forms, slack } = await shared(c, redirectUri);
  const url = new URL(await slack.begin(origin, () => {}));
  expect(url.searchParams.get("redirect_uri")).toBe(redirectUri);
  const query = "?code=ok&state=" + url.searchParams.get("state");
  expect(await (await fetch("http://127.0.0.1:" + port + "/example-slack" + query)).text()).toContain("Connected");
  expect(forms[0].get("redirect_uri")).toBe(redirectUri);
});

it("keeps a loopback redirectUri on its own listener when a shared callback is configured", async () => {
  const port = await freePort();
  const c = config.parse({
    oauthCallback: { url: "http://127.0.0.1:" + port + "/oauth/callback", port },
  }).oauthCallback!;
  const redirectUri = "http://127.0.0.1:" + (await freePort()) + "/oauth/callback";
  const { origin, slack } = await shared(c, redirectUri);
  const url = new URL(await slack.begin(origin, () => {}));
  expect(url.searchParams.get("redirect_uri")).toBe(redirectUri);
  await expect(fetch("http://127.0.0.1:" + port + "/oauth/callback")).rejects.toThrow();
  expect(await (await fetch(redirectUri + "?code=ok&state=" + url.searchParams.get("state"))).text()).toContain(
    "Connected",
  );
});

it("preserves the listener's trailing slash for an exact manual redirect URI", async () => {
  const port = await freePort();
  const url = "https://proxy.example/oauth";
  const c = config.parse({ oauthCallback: { url, port, path: "/local/" } }).oauthCallback!;
  const { origin, forms, slack } = await shared(c, url);
  const auth = new URL(await slack.begin(origin, () => {}));
  const query = "?code=ok&state=" + auth.searchParams.get("state");
  const local = "http://127.0.0.1:" + port + "/local";
  expect((await fetch(local + query)).status).toBe(404);
  expect(await (await fetch(local + "/" + query)).text()).toContain("Connected");
  expect(forms[0].get("redirect_uri")).toBe(url);
});

it("says a manual client without the shared callback needs its port or redirect URI", async () => {
  const { origin } = await provider();
  const d = definition.parse({
    name: "acme",
    transport: "http",
    target: origin,
    auth: "oauth",
    oauthClient: { id: "app" },
  });
  await expect(login(d).begin(origin, () => {})).rejects.toThrow("needs a callback port or redirect URI");
});
