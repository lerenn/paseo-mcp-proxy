import { mkdirSync, readFileSync, renameSync, writeFileSync, lstatSync } from "node:fs";
import { environment } from "./environment";
import { readPrivate } from "./private";
import { join, dirname } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { config, defaultGroups, workspaceId, type Definition } from "../shared/contracts";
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
type Kind = "client" | "key";
// Where a workspace is, kept for workspaces that have their own MCPs so they reconnect after a restart.
export type WorkspaceInfo = { project: string; directory: string; name: string };
const kinds: Kind[] = ["client", "key"];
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
    credentials: Record<string, { binding?: string; value: string }>;
    workspaces: Record<string, WorkspaceInfo>;
  };
  constructor(private home: string) {
    const dir = join(home, "plugin-data/lerenn/paseo-mcp-proxy");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.file = join(dir, "private.json");
    // Holds keys and tokens, so it is read only as a private file.
    const saved = JSON.parse(readPrivate(this.file, 64 * 1024 * 1024) ?? "{}");
    this.state = {
      disconnected: {},
      disabled: {},
      trusted: {},
      secrets: {},
      credentials: {},
      workspaces: {},
      ...saved,
    };
  }
  path(scope: string) {
    if (!scope) return join(this.home, "plugins/lerenn/mcp-proxy/config.json");
    // Workspace MCPs live with the daemon, never in a repository.
    const workspace = workspaceId(scope);
    if (workspace !== undefined)
      return join(
        this.home,
        "plugin-data/lerenn/paseo-mcp-proxy/workspaces",
        digest(workspace).slice(0, 32),
        "config.json",
      );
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
    return environment(file(""), scope && !workspaceId(scope) ? file(scope) : undefined);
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
    return new Set(Object.values(this.state.trusted).filter((scope) => !workspaceId(scope)));
  }
  groups() {
    return this.load("").groups ?? defaultGroups;
  }
  workspaces() {
    return this.state.workspaces;
  }
  setWorkspace(scope: string, info: WorkspaceInfo) {
    const saved = this.state.workspaces[scope];
    if (saved && JSON.stringify(saved) === JSON.stringify(info)) return;
    this.state.workspaces[scope] = info;
    this.persist();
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
    for (const kind of kinds) delete this.state.credentials[this.credentialId(scope, kind, d)];
    this.persist();
  }
  // A saved edit: tokens belong to the exact definition, so they go unless only labels changed. The API key and
  // the client secret stay while the MCP ID, target and client ID stay.
  replace(scope: string, prev: Definition, next: Definition, resolved = prev) {
    this.adopt(scope, prev, resolved);
    if (this.endpoint(scope, prev) !== this.endpoint(scope, next))
      delete this.state.secrets[this.endpoint(scope, prev)];
    for (const kind of kinds) {
      const id = this.credentialId(scope, kind, prev);
      if (id !== this.credentialId(scope, kind, next)) delete this.state.credentials[id];
    }
    this.persist();
  }
  endpoint(scope: string, d: Definition) {
    // Who gets it (groups) and how long a call may take are labels too: changing them keeps its key.
    const { disabled, disabledTools, displayName, instructions, groups, timeoutSeconds, ...endpoint } = d;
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
    this.adopt(scope, d, resolved);
    // Replace the object so an in-flight refresh cannot restore old tokens.
    delete this.state.secrets[this.endpoint(scope, d)];
    this.setCredential(scope, "client", d, value, resolved);
  }
  setApiKey(scope: string, d: Definition, value: string, resolved = d) {
    this.adopt(scope, d, resolved);
    this.setCredential(scope, "key", d, value, resolved);
  }
  clientSecret(scope: string, d: Definition, resolved = d) {
    return this.credential(scope, "client", d, resolved);
  }
  apiKey(scope: string, d: Definition, resolved = d) {
    return this.credential(scope, "key", d, resolved);
  }
  // What the user typed is keyed by what identifies it (MCP ID, target and client ID), not by the whole
  // definition, so changing scopes, a port or a header keeps it.
  private credentialId(scope: string, kind: Kind, d: Definition) {
    return digest(scope, kind, d.name, d.target, kind === "client" ? d.oauthClient?.id : undefined);
  }
  private binding(scope: string, kind: Kind, d: Definition, resolved: Definition) {
    const id = this.credentialId(scope, kind, d);
    const bound = this.credentialId(scope, kind, resolved);
    return id === bound ? undefined : bound;
  }
  private credential(scope: string, kind: Kind, d: Definition, resolved = d) {
    this.adopt(scope, d, resolved);
    const saved = this.state.credentials[this.credentialId(scope, kind, d)];
    return saved && saved.binding === this.binding(scope, kind, d, resolved) ? saved.value : undefined;
  }
  private setCredential(scope: string, kind: Kind, d: Definition, value: string | null, resolved = d) {
    const id = this.credentialId(scope, kind, d);
    if (value === null) delete this.state.credentials[id];
    else this.state.credentials[id] = { binding: this.binding(scope, kind, d, resolved), value };
    this.persist();
  }
  // Earlier versions kept the key and the client secret with the tokens; move them on first use.
  private adopt(scope: string, d: Definition, resolved = d) {
    const saved = this.state.secrets[this.endpoint(scope, d)];
    if (!saved || (saved.key === undefined && saved.clientSecret === undefined)) return;
    const endpoint = this.endpoint(scope, resolved);
    if (saved.binding === (endpoint === this.endpoint(scope, d) ? undefined : endpoint)) {
      for (const [kind, value] of [
        ["key", saved.key],
        ["client", saved.clientSecret],
      ] as const) {
        const id = this.credentialId(scope, kind, d);
        if (value !== undefined && !this.state.credentials[id])
          this.state.credentials[id] = { binding: this.binding(scope, kind, d, resolved), value };
      }
    }
    delete saved.key;
    delete saved.clientSecret;
    this.persist();
  }
  persist() {
    save(this.file, this.state);
  }
}
