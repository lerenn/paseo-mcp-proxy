import { setTimeout, clearTimeout } from "node:timers";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { auth, type OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { callbackUrl, loopbackBinding, type Definition, type OAuthCallback } from "../shared/contracts";
import type { Secret } from "./store";
import { callbackCode } from "./callback";

export class SignInRequired extends Error {}
// The person pressed Deny (or the provider refused) on the consent page: the sign-in is over, not waiting.
export class SignInDeclined extends Error {}
const declinedPage = "Sign-in declined. Return to Paseo.";
// One listener for every sign-in that uses the configured callback, routed by state. Open only while one is pending.
// A manual client may register a redirect URI under the callback's path; that sub-path answers only while its
// sign-in is pending.
export class Callbacks {
  private pending = new Map<string, { path: string; redirect: string; finish: (url: string) => Promise<boolean> }>();
  private listener?: { key: string; server: ReturnType<typeof createServer>; ready: Promise<void> };
  constructor(readonly config: () => OAuthCallback | undefined) {}
  // Whether a redirect URI is the callback's address or a path under it.
  static covers(c: OAuthCallback, redirect: string) {
    const base = new URL(c.url);
    const url = new URL(redirect);
    const path = base.pathname.replace(/\/$/, "");
    return (
      url.origin === base.origin &&
      !url.search &&
      (url.pathname === base.pathname || url.pathname.startsWith(path + "/"))
    );
  }
  // Where the listener sees a redirect URI, after a reverse proxy maps the callback's path to c.path.
  private static local(c: OAuthCallback, redirect: string) {
    const base = new URL(c.url).pathname;
    const path = new URL(redirect).pathname;
    const local = c.path ?? base;
    if (path === base) return local;
    return local.replace(/\/$/, "") + path.slice(base.replace(/\/$/, "").length);
  }
  async open(c: OAuthCallback, state: string, finish: (url: string) => Promise<boolean>, redirect = c.url) {
    const key = JSON.stringify(c);
    if (this.listener && this.listener.key !== key) throw Error("OAuth callback settings changed. Retry sign-in.");
    if (!this.listener) {
      const server = createServer(async (req, res) => {
        try {
          const request = new URL(req.url ?? "/", c.url);
          res.setHeader("connection", "close");
          // Answer only the callback path and the paths of pending sign-ins, so nothing else is exposed.
          const paths = [...this.pending.values()].map((p) => p.path);
          if (request.pathname !== Callbacks.local(c, c.url) && !paths.includes(request.pathname))
            return void res.writeHead(404).end();
          const pending = this.pending.get(request.searchParams.get("state") ?? "");
          if (!pending || pending.path !== request.pathname) throw Error();
          const url = new URL(pending.redirect);
          url.search = request.search;
          const ok = await pending.finish(url.href);
          res.end(ok ? "Connected. Return to Paseo." : "Sign-in failed. Retry in Paseo.");
        } catch (error) {
          if (error instanceof SignInDeclined) return void res.end(declinedPage);
          res.writeHead(400).end("Invalid callback");
        }
      });
      const ready = new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(c.port, c.host, resolve);
      });
      this.listener = { key, server, ready };
    }
    const listener = this.listener;
    try {
      await listener.ready;
    } catch (error) {
      if (this.listener === listener) this.listener = undefined;
      throw error;
    }
    this.pending.set(state, { path: Callbacks.local(c, redirect), redirect, finish });
    return () => {
      this.pending.delete(state);
      if (this.pending.size || this.listener !== listener) return;
      listener.server.close();
      this.listener = undefined;
    };
  }
}
export class Login implements OAuthClientProvider {
  private complete?: (code: string) => Promise<boolean>;
  private decline?: (reason: string) => void;
  private verifier = "";
  private nonce = randomUUID();
  private url?: string;
  private release?: () => void;
  private external?: OAuthCallback;
  private timer?: NodeJS.Timeout | number;
  constructor(
    private secret: Secret,
    private persist: () => void,
    private manual?: Definition["oauthClient"],
    private environmentSecret?: string,
    private callbacks?: Callbacks,
    // Scopes to ask for, for a dynamically registered client as much as a manual one.
    private scopes?: string[],
  ) {}
  get redirectUrl() {
    if (this.manual) return this.manual.redirectUri ?? this.external?.url ?? callbackUrl(this.manual.port ?? 0);
    return this.secret.redirect ?? "http://127.0.0.1/callback";
  }
  get clientMetadata() {
    return {
      client_name: "Paseo MCP Proxy",
      redirect_uris: [this.redirectUrl],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      ...(this.scope ? { scope: this.scope } : {}),
    };
  }
  private get scope() {
    const scopes = this.scopes?.length ? this.scopes : this.manual?.scopes;
    return scopes?.length ? scopes.join(" ") : undefined;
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
    if (!this.release) throw new SignInRequired("Sign in required");
    for (const [key, value] of Object.entries(this.manual?.authorizeParams ?? {})) url.searchParams.set(key, value);
    this.url = url.href;
  }
  // The consent page of the sign-in in progress.
  get pending() {
    return this.release ? this.url : undefined;
  }
  // Stops the sign-in in progress without completing it. False when none is.
  cancel() {
    const active = !!this.release;
    this.close();
    return active;
  }
  close() {
    clearTimeout(this.timer);
    this.release?.();
    this.release = undefined;
    this.complete = undefined;
    this.decline = undefined;
  }
  async finish(value: string) {
    if (!this.complete || !this.release) throw Error("This sign-in expired or was cancelled. Start a new sign-in.");
    let code: string;
    try {
      code = callbackCode(value, this.redirectUrl, this.nonce);
    } catch (error) {
      // A refusal for this sign-in ends it now, instead of leaving it waiting until the link expires.
      const message = error instanceof Error ? error.message : "";
      if (message.startsWith("The provider declined") && stateOf(value) === this.nonce) {
        const decline = this.decline;
        this.close();
        decline?.(message.replace(/^The provider /, "the provider ").replace(/\.$/, ""));
        throw new SignInDeclined(message);
      }
      throw error;
    }
    return this.complete(code);
  }
  async begin(serverUrl: string, done: (success: boolean, expired?: boolean, reason?: string) => void) {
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
    this.decline = (reason) => done(false, false, reason);
    // A manual client's exact redirect URI uses the shared callback only when it is that address or under it.
    const shared = this.callbacks?.config();
    const redirect = this.manual?.redirectUri;
    this.external = shared && (!redirect || Callbacks.covers(shared, redirect)) ? shared : undefined;
    // Without the shared callback, a manual client needs the redirect its app registered.
    if (this.manual && !this.external && !redirect && this.manual.port === undefined)
      throw Error(
        "This manual client needs a callback port or redirect URI. Edit the MCP and enter the one its app registered",
      );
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
      if (this.external) {
        this.release = await this.callbacks!.open(this.external, this.nonce, (url) => this.finish(url), redirect);
        this.secret.redirect = redirect ?? this.external.url;
      } else {
        const listener = createServer(async (req, res) => {
          try {
            const ok = await this.finish(new URL(req.url ?? "/", this.redirectUrl).href);
            res.end(ok ? "Connected. Return to Paseo." : "Sign-in failed. Retry in Paseo.");
          } catch (error) {
            if (error instanceof SignInDeclined) return void res.end(declinedPage);
            res.writeHead(400).end("Invalid callback");
          }
        });
        this.release = () => listener.close();
        await new Promise<void>((resolve, reject) => {
          listener.once("error", reject);
          const bind = this.manual?.redirectUri ? loopbackBinding(this.manual.redirectUri) : undefined;
          listener.listen(bind?.port ?? (this.manual?.redirectUri ? 0 : this.manual?.port ?? 0), bind?.host ?? "127.0.0.1", resolve);
        });
        const address = listener.address();
        if (!address || typeof address === "string") throw Error();
        this.secret.redirect = "http://127.0.0.1:" + address.port + "/callback";
      }
      this.invalidateCredentials("all");
      this.timer = setTimeout(() => {
        this.close();
        done(false, true);
      }, 600000);
      // Configured scopes win over the scopes a server advertises.
      await auth(this, { serverUrl, scope: this.scope, fetchFn });
      if (!this.url) throw Error();
      return this.url;
    } catch (error) {
      this.close();
      if ((error as NodeJS.ErrnoException)?.code === "EADDRINUSE")
        throw Error("OAuth callback port in use. Finish the other sign-in or choose another port.");
      if ((error as NodeJS.ErrnoException)?.syscall === "listen")
        throw Error("Cannot open the OAuth callback listener.");
      if (error instanceof Error && error.message.startsWith("OAuth callback")) throw error;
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

// The state of a pasted or received callback address, when it has one.
function stateOf(value: string) {
  try {
    return new URL(value.trim().replace(/^["'`<]+|["'`>]+$/g, "")).searchParams.get("state") ?? undefined;
  } catch {
    return undefined;
  }
}
