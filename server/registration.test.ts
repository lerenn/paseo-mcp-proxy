import { afterEach, expect, it } from "vitest";
import { createServer } from "node:http";
import { Login } from "./oauth";

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const fn of cleanup.reverse()) await fn();
  cleanup.length = 0;
});
// An authorization server whose registration endpoint answers with the given status.
async function provider(status: number, body = "Forbidden") {
  let origin = "";
  const server = createServer(async (req, res) => {
    for await (const _ of req);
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
    else if (req.url === "/register") res.writeHead(status, { "content-type": "text/plain" }).end(body);
    else res.writeHead(401, { "www-authenticate": "Bearer" }).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => {
    server.closeAllConnections();
    server.close();
  });
  origin = "http://127.0.0.1:" + (server.address() as { port: number }).port;
  return origin;
}
function signIn(origin: string) {
  const login = new Login({}, () => {});
  cleanup.push(() => login.close());
  return login.begin(origin, () => {});
}
const approved =
  "127.0.0.1 only allows approved apps to sign in. Without an app of your own registered with 127.0.0.1 " +
  "(Edit this MCP → Browser OAuth → Manual client), this server can't be used through the proxy.";

it.each([
  [403, "Forbidden"],
  [401, "Unauthorized"],
  [403, JSON.stringify({ error: "access_denied", error_description: "Only approved apps" })],
])("says plainly when registration answers %i", async (status, body) => {
  await expect(signIn(await provider(status, body))).rejects.toThrow(approved);
});

it("keeps the generic message when registration fails another way", async () => {
  await expect(signIn(await provider(500, "Internal error"))).rejects.toThrow(
    "OAuth discovery or client registration failed",
  );
});
