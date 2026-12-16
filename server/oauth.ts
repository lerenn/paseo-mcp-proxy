import { setTimeout, clearTimeout } from "node:timers";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { auth, type OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { callbackUrl, loopbackBinding, type Definition } from "../shared/contracts";
import type { Secret } from "./store";

export class SignInRequired extends Error {}
export class Login implements OAuthClientProvider {
  private complete?: (code: string) => Promise<boolean>;
  private verifier = "";
  private nonce = randomUUID();
  private url?: string;
  private listener?: ReturnType<typeof createServer>;
  private timer?: NodeJS.Timeout | number;
  constructor(
    private secret: Secret,
    private persist: () => void,
    private manual?: Definition["oauthClient"],
    private environmentSecret?: string,
  ) {}
  get redirectUrl() {
    if (this.manual) return this.manual.redirectUri ?? callbackUrl(this.manual.port ?? 0);
    return this.secret.redirect ?? "http://127.0.0.1/callback";
  }
  get clientMetadata() {
    return {
      client_name: "Paseo MCP Proxy",
      redirect_uris: [this.redirectUrl],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      ...(this.manual?.scopes?.length ? { scope: this.scope } : {}),
    };
  }
  private get scope() {
    return this.manual?.scopes?.length ? this.manual.scopes.join(" ") : undefined;
  }
  state() {
    return this.nonce;
  }
  clientInformation() {
    if (this.manual)
      return { client_id: this.manual.id, client_secret: this.environmentSecret ?? this.secret.clientSecret };
    return this.secret.client;
  }
  saveClientInformation(client: NonNullable<Secret["client"]>) {
    this.secret.client = client;
    this.persist();
  }
  tokens() {
    return this.secret.tokens;
  }
  saveTokens(tokens: NonNullable<Secret["tokens"]>) {
    this.secret.tokens = tokens;
    this.persist();
  }
  invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery") {
    if (scope === "all" || scope === "client") delete this.secret.client;
    if (scope === "all" || scope === "tokens") delete this.secret.tokens;
    if (scope === "all" || scope === "verifier") this.verifier = "";
    this.persist();
  }
  saveCodeVerifier(value: string) {
    this.verifier = value;
  }
  codeVerifier() {
    return this.verifier;
  }
  redirectToAuthorization(url: URL) {
    if (!this.listener) throw new SignInRequired("Sign in required");
    for (const [key, value] of Object.entries(this.manual?.authorizeParams ?? {})) url.searchParams.set(key, value);
    this.url = url.href;
  }
  // The consent page of the sign-in in progress.
  get pending() {
    return this.listener ? this.url : undefined;
  }
  // Stops the sign-in in progress without completing it. False when none is.
  cancel() {
    const active = !!this.listener;
    this.close();
    return active;
  }
  close() {
    clearTimeout(this.timer);
    this.listener?.close();
    this.listener = undefined;
    this.complete = undefined;
  }
  async finish(value: string) {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      throw Error("Invalid callback URL");
    }
    const expected = new URL(this.redirectUrl);
    const code = url?.searchParams.get("code");
    if (
      !this.complete ||
      !this.listener ||
      !url ||
      url.origin !== expected.origin ||
      url.pathname !== expected.pathname ||
      url.searchParams.get("state") !== this.nonce ||
      !code
    )
      throw Error("Invalid or expired callback URL");
    return this.complete(code);
  }
  async begin(serverUrl: string, done: (success: boolean, expired?: boolean) => void) {
    this.close();
    this.nonce = randomUUID();
    this.url = undefined;
    this.complete = async (authorizationCode) => {
      this.close();
      let ok = false;
      try {
        ok = (await auth(this, { serverUrl, authorizationCode, scope: this.scope })) === "AUTHORIZED";
      } catch {}
      done(ok);
      return ok;
    };
    const listener = (this.listener = createServer(async (req, res) => {
      try {
        const ok = await this.finish(new URL(req.url ?? "/", this.redirectUrl).href);
        res.end(ok ? "Connected. Return to Paseo." : "Sign-in failed. Retry in Paseo.");
      } catch {
        res.writeHead(400).end("Invalid callback");
      }
    }));
    // Registration is the only JSON POST that auth() makes, so its status tells a refusal from other failures.
    let refused: string | undefined;
    const fetchFn: typeof fetch = async (input, init) => {
      const response = await fetch(input, init);
      const json = new Headers(init?.headers).get("content-type")?.startsWith("application/json");
      if (init?.method === "POST" && json && (response.status === 401 || response.status === 403))
        refused = new URL(input instanceof Request ? input.url : input).hostname;
      return response;
    };
    try {
      await new Promise<void>((resolve, reject) => {
        listener.once("error", reject);
        // Otherwise the browser can't reach the listener, and the user pastes the callback.
        const bind = this.manual?.redirectUri ? loopbackBinding(this.manual.redirectUri) : undefined;
        listener.listen(bind?.port ?? (this.manual?.redirectUri ? 0 : this.manual?.port ?? 0), bind?.host ?? "127.0.0.1", resolve);
      });
      const address = listener.address();
      if (!address || typeof address === "string") throw Error();
      this.secret.redirect = "http://127.0.0.1:" + address.port + "/callback";
      this.invalidateCredentials("all");
      this.timer = setTimeout(() => {
        this.close();
        done(false, true);
      }, 300000);
      // Configured scopes win over the scopes a server advertises.
      await auth(this, { serverUrl, fetchFn, scope: this.scope });
      if (!this.url) throw Error();
      return this.url;
    } catch (error) {
      this.close();
      if ((error as NodeJS.ErrnoException)?.code === "EADDRINUSE")
        throw Error("OAuth callback port in use. Finish the other sign-in or choose another registered port.");
      if (error instanceof Error && error.message.includes("does not support dynamic client registration"))
        throw Error("This provider requires a registered app. Edit this MCP and select Browser OAuth → Manual client.");
      if (refused)
        throw Error(
          refused +
            " only allows approved apps to sign in. Without an app of your own registered with " +
            refused +
            " (Edit this MCP → Browser OAuth → Manual client), this server can't be used through the proxy.",
        );
      throw Error("OAuth discovery or client registration failed");
    }
  }
}
