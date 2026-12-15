import { mkdirSync, readFileSync, renameSync, writeFileSync, lstatSync } from "node:fs";
import { environment } from "./environment";
import { readPrivate } from "./private";
import { join, dirname } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { config, type Definition } from "../shared/contracts";
import type { OAuthClientInformationMixed, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
export type Secret = {
  binding?: string;
  clientSecret?: string;
  key?: string;
  client?: OAuthClientInformationMixed;
  tokens?: OAuthTokens;
  redirect?: string;
};
function read(path: string) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw e;
  }
}
function save(path: string, value: unknown) {
  const temp = path + "." + randomUUID();
  writeFileSync(temp, JSON.stringify(value, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  renameSync(temp, path);
}
export function digest(...values: unknown[]) {
  return createHash("sha256").update(JSON.stringify(values)).digest("hex");
}
export class Store {
  private file: string;
  private state: {
    disconnected: Record<string, boolean>;
    disabled: Record<string, boolean>;
    trusted: Record<string, string>;
    secrets: Record<string, Secret>;
  };
  constructor(private home: string) {
    const dir = join(home, "plugin-data/lerenn/paseo-mcp-proxy");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.file = join(dir, "private.json");
    // Holds keys and tokens, so it is read only as a private file.
    const saved = JSON.parse(readPrivate(this.file, 64 * 1024 * 1024) ?? "{}");
    this.state = { disconnected: {}, disabled: {}, trusted: {}, secrets: {}, ...saved };
  }
  path(scope: string) {
    if (!scope) return join(this.home, "plugins/lerenn/mcp-proxy/config.json");
    let path = scope;
    for (const part of [".paseo", "plugins", "mcp-proxy", "config.json"]) {
      path = join(path, part);
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (stat && !(part === "config.json" ? stat.isFile() : stat.isDirectory()))
        throw Error("Unexpected project configuration path");
    }
    return path;
  }
  environment(scope: string) {
    const file = (root: string) => join(dirname(this.path(root)), ".env");
    return environment(file(""), scope ? file(scope) : undefined);
  }
  approval(scope: string, d: Definition, env = this.environment(scope)) {
    const inputs = env.projectInputs(d);
    return inputs.length ? digest(scope, d, inputs) : digest(scope, d);
  }
  load(scope: string) {
    return config.parse(read(this.path(scope)));
  }
  write(scope: string, value: ReturnType<Store["load"]>) {
    const path = this.path(scope);
    mkdirSync(join(path, ".."), { recursive: true });
    save(path, config.parse(value));
  }
  trusted(id: string) {
    return Object.hasOwn(this.state.trusted, id);
  }
  trustedProjects() {
    return new Set(Object.values(this.state.trusted));
  }
  trust(id: string, scope: string) {
    if (!this.trusted(id)) {
      this.state.trusted[id] = scope;
      this.persist();
    }
  }
  isDisconnected(scope: string, d: Definition) {
    return !!this.state.disconnected[digest(scope, d.name)];
  }
  setDisconnected(scope: string, d: Definition, disconnected: boolean) {
    if (this.isDisconnected(scope, d) === disconnected) return;
    const key = digest(scope, d.name);
    if (disconnected) this.state.disconnected[key] = true;
    else delete this.state.disconnected[key];
    this.persist();
  }
  isDisabled(scope: string, d: Definition) {
    return this.state.disabled[digest(scope, d.name)] ?? d.disabled;
  }
  setDisabled(scope: string, d: Definition, disabled: boolean) {
    const key = digest(scope, d.name);
    delete this.state.disconnected[key];
    if (disabled === d.disabled) delete this.state.disabled[key];
    else this.state.disabled[key] = disabled;
    this.persist();
  }
  forget(scope: string, d: Definition) {
    delete this.state.disconnected[digest(scope, d.name)];
    delete this.state.disabled[digest(scope, d.name)];
    delete this.state.trusted[this.approval(scope, d)];
    delete this.state.secrets[this.endpoint(scope, d)];
    this.persist();
  }
  endpoint(scope: string, d: Definition) {
    const { disabled, disabledTools, displayName, instructions, ...endpoint } = d;
    return digest(scope, endpoint);
  }
  secret(scope: string, d: Definition, resolved = d) {
    // Index by template for removal, but never reuse credentials across resolved destinations.
    const id = this.endpoint(scope, d);
    const endpoint = this.endpoint(scope, resolved);
    const binding = id === endpoint ? undefined : endpoint;
    const saved = this.state.secrets[id];
    if (saved && saved.binding === binding) return saved;
    return (this.state.secrets[id] = { binding } as Secret);
  }
  setClientSecret(scope: string, d: Definition, value: string | null, resolved = d) {
    const id = this.endpoint(scope, d);
    // Replace the object so an in-flight refresh cannot restore old tokens.
    delete this.state.secrets[id];
    const secret = this.secret(scope, d, resolved);
    if (value !== null) secret.clientSecret = value;
    this.persist();
  }
  persist() {
    save(this.file, this.state);
  }
}
