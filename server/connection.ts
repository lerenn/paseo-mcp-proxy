import { setTimeout, clearTimeout } from "node:timers";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ToolListChangedNotificationSchema, type Tool } from "@modelcontextprotocol/sdk/types.js";
import type { Definition } from "../shared/contracts";
import type { Secret } from "./store";
import { Login, SignInRequired, type Callbacks } from "./oauth";

export class Connection {
  client?: Client;
  tools: Tool[] = [];
  status = "Connecting";
  // The last sign-in was cancelled, so the sign-in card can say so.
  signInCancelled = false;
  // Why the last sign-in failed, in plain words; an expired link is not a failure.
  signInFailure?: string;
  private login: Login;
  private pending?: Promise<void>;
  private next = 0;
  private delay = 1000;
  private disposed = false;
  private challenge?: string;
  private async probe(input: string | URL, init?: RequestInit) {
    const response = await fetch(input, init);
    if (response.status === 401 || response.status === 403) {
      const challenge = response.headers.get("www-authenticate") ?? "";
      this.challenge = /api[-_ ]?key/i.test(challenge)
        ? "API key required"
        : /resource_metadata|oauth/i.test(challenge)
          ? "Sign in required"
          : "Authentication required";
    }
    return response;
  }
  constructor(
    readonly d: Definition,
    readonly scope: string,
    private secret: Secret,
    persist: () => void,
    private log: (message: string) => void,
    readonly fingerprint = "",
    private environmentKey?: string,
    environmentSecret?: string,
    callbacks?: Callbacks,
    // Where a local command runs: the project root, or the workspace directory for a workspace MCP.
    private cwd?: string,
  ) {
    this.login = new Login(secret, persist, this.d.oauthClient, environmentSecret, callbacks);
  }
  private transport(transport: Definition["transport"]) {
    const { target, auth, header, args } = this.d;
    const key = auth === "key" ? (this.environmentKey ?? this.secret.key) : undefined;
    if (transport === "stdio")
      return new StdioClientTransport({
        command: target,
        args,
        cwd: this.cwd,
        stderr: "ignore",
        env: key ? { ...this.d.env, [header]: key } : this.d.env,
      });
    const oauth = auth === "oauth" || (auth === "auto" && !!this.secret.tokens);
    const options = {
      fetch: auth === "auto" && !oauth ? this.probe.bind(this) : undefined,
      authProvider: oauth ? this.login : undefined,
      requestInit: key
        ? { headers: { [header]: header.toLowerCase() === "authorization" ? "Bearer " + key : key } }
        : undefined,
    };
    return transport === "sse"
      ? new SSEClientTransport(new URL(target), options)
      : new StreamableHTTPClientTransport(new URL(target), options);
  }
  checkAuthentication(error: unknown) {
    if (this.disposed || this.status === "Signing in") return false;
    const unauthorized = error instanceof StreamableHTTPError && error.code === 401;
    const oauth = this.d.auth === "oauth" || this.d.auth === "auto";
    if (
      !this.challenge &&
      !(oauth && (unauthorized || error instanceof SignInRequired || (!this.secret.tokens && this.d.auth === "oauth")))
    )
      return false;
    this.drop();
    this.status = this.challenge ?? "Sign in required";
    this.next = Infinity;
    this.log(this.status);
    return true;
  }
  private drop() {
    const old = this.client;
    this.client = undefined;
    this.tools = [];
    void old?.close().catch(() => {});
  }
  close() {
    this.disposed = true;
    this.drop();
    this.login.close();
  }
  get signInUrl() {
    return this.login.pending;
  }
  async finishSignIn(value: string) {
    if (!(await this.login.finish(value))) throw Error("Sign-in failed. Please retry.");
  }
  cancelSignIn() {
    this.signInFailure = undefined;
    if (!this.login.cancel()) return false;
    this.status = "Sign in required";
    this.signInCancelled = true;
    this.next = Infinity;
    this.log("Sign-in cancelled");
    return true;
  }
  async signIn() {
    this.signInCancelled = false;
    this.signInFailure = undefined;
    this.drop();
    this.status = "Signing in";
    this.next = Infinity;
    try {
      return await this.login.begin(this.d.target, (ok, expired) => {
        this.status = ok ? "Connecting" : "Sign in required";
        if (!ok && !expired) this.signInFailure = "the provider did not accept it";
        this.next = 0;
        void this.refresh();
      });
    } catch (e) {
      this.status = "Sign in required";
      this.signInFailure = e instanceof Error ? e.message.replace(/\.$/, "") : "the sign-in did not start";
      this.next = 0;
      throw e;
    }
  }
  refresh() {
    if (this.pending) return this.pending;
    if (this.disposed || Date.now() < this.next) return Promise.resolve();
    this.pending = this.sync().finally(() => {
      this.pending = undefined;
    });
    return this.pending;
  }
  private async sync(transport = this.d.transport): Promise<void> {
    if (this.d.auth === "key" && !this.environmentKey && !this.secret.key) {
      this.status = "Key required";
      return;
    }
    if (this.d.auth === "oauth" && !this.secret.tokens) {
      this.status = "Sign in required";
      return;
    }
    const existing = this.client;
    const client = (this.client ??= new Client({ name: "paseo-mcp-proxy", version: "0.1.0" }));
    try {
      if (!existing) {
        this.challenge = undefined;
        this.status = "Connecting";
        client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
          this.next = 0;
          void this.refresh();
        });
        let timer: NodeJS.Timeout | number | undefined;
        try {
          await Promise.race([
            client.connect(this.transport(transport)),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(Error("Timeout")), 20000);
            }),
          ]);
        } catch (error) {
          // Only negotiate during initialization. Never retry a tool call on another transport.
          if (
            transport === "auto" &&
            client === this.client &&
            error instanceof StreamableHTTPError &&
            [400, 404, 405, 415].includes(error.code ?? 0)
          ) {
            this.drop();
            return this.sync("sse");
          }
          throw error;
        } finally {
          clearTimeout(timer);
        }
        if (client !== this.client) return;
        client.onclose = () => {
          if (client === this.client) {
            this.client = undefined;
            this.tools = [];
            this.status = "Disconnected · retrying";
            this.log(this.status);
            this.next = Date.now() + this.delay;
            this.delay = Math.min(this.delay * 2, 60000);
          }
        };
      }
      const tools: Tool[] = [];
      let cursor: string | undefined;
      do {
        const page = await client.listTools({ cursor }, { timeout: 15000 });
        tools.push(...page.tools);
        cursor = page.nextCursor;
      } while (cursor && client === this.client);
      if (client !== this.client) return;
      this.tools = tools;
      this.status = "Connected";
      if (!existing) this.log(this.status);
      this.next = Date.now() + 60000;
      this.delay = 1000;
    } catch (error) {
      if (client !== this.client || this.checkAuthentication(error)) return;
      this.drop();
      this.status = "Connection failed · retrying";
      this.log(this.status);
      this.next = Date.now() + this.delay;
      this.delay = Math.min(this.delay * 2, 60000);
    }
  }
}
