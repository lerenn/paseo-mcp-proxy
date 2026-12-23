import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
// Keep legacy IDs valid so existing trust records and credentials remain usable.
const name = z.string().regex(/^[a-zA-Z0-9-]+$/, "Use letters, digits or hyphens in the MCP ID.");
export function mcpId(displayName: string) {
  return displayName
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}
export const instructionLimit = 500;
// Seconds a tool call may take, unless its MCP sets timeoutSeconds. Paseo itself ends a tool call after 10 minutes,
// so an MCP's own limit stays under that.
export const callLimit = 300;
const maxCallLimit = 540;
// Authorization parameters the sign-in flow owns.
const ownedParam = (key: string) =>
  ["client_id", "redirect_uri", "state", "response_type", "scope", "resource"].includes(key) ||
  key.startsWith("code_challenge");
export const callbackUrl = (port: number) => "http://localhost:" + port + "/callback";
// Only a loopback callback can be out of the browser's reach, so only then does the user paste it.
export function loopback(signInUrl: string) {
  try {
    const host = new URL(new URL(signInUrl).searchParams.get("redirect_uri") ?? "").hostname;
    return ["127.0.0.1", "localhost", "[::1]"].includes(host);
  } catch {
    return false;
  }
}
// Where a callback listener for this redirect URI must bind, or undefined when it can't serve it.
export function loopbackBinding(redirectUri: string) {
  const u = new URL(redirectUri);
  const host = u.hostname === "localhost" ? "127.0.0.1" : u.hostname.replace(/^\[|\]$/g, "");
  if (u.protocol !== "http:" || !["127.0.0.1", "::1"].includes(host)) return undefined;
  return { host, port: Number(u.port || 80) };
}
const variable = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "Enter an environment variable name, such as MCP_TOKEN.");
export const reference = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
const scope = z.string().regex(/^[\x21\x23-\x5b\x5d-\x7e]+$/, "Enter each scope without spaces or quotes.");
export const definition = z
  .strictObject({
    name,
    displayName: z.string().trim().min(1, "Enter a display name.").optional(),
    instructions: z.string().trim().max(instructionLimit).optional(),
    transport: z.enum(["auto", "http", "sse", "stdio"]),
    target: z.string().trim().min(1),
    args: z.array(z.string()).default([]),
    auth: z.enum(["auto", "none", "key", "oauth"]).default("none"),
    keyEnv: variable.optional(),
    // OAuth scopes to ask for at sign-in, with a dynamically registered client or a manual one. Without them the
    // provider picks, often read-only.
    scopes: z.array(scope).optional(),
    env: z.record(variable, z.string()).optional(),
    oauthClient: z
      .strictObject({
        id: z.string().trim().min(1, "Enter the OAuth client ID."),
        secretEnv: variable.optional(),
        port: z.number().int().min(1024).max(65535).optional(),
        // The exact redirect URI the app registered, sent verbatim. A loopback one sets where the listener binds.
        redirectUri: z
          .string()
          .refine((s) => validUrl(s) && !s.includes("#"), "Enter an HTTP(S) redirect URI without credentials.")
          .optional(),
        scopes: z.array(scope).optional(),
        // Extra authorization query parameters, such as a workspace hint or a provider's own scope parameter.
        authorizeParams: z
          .record(
            z
              .string()
              .regex(/^[A-Za-z0-9_.-]+$/, "Use letters, digits, dots, underscores or hyphens in parameter names.")
              .refine((k) => !ownedParam(k), "Sign-in sets this parameter itself."),
            z.string(),
          )
          .optional(),
      })
      .optional(),
    header: z
      .string()
      .regex(/^[A-Za-z0-9_-]+$/)
      .default("Authorization"),
    disabledTools: z.array(z.string()).default([]),
    // No default here: a new key would change every saved definition's digest, and with it its trust.
    timeoutSeconds: z
      .number()
      .int()
      .min(1)
      .max(maxCallLimit)
      .optional()
      .describe("Longest a tool call may take, in seconds. Default " + callLimit + "."),
    disabled: z.boolean().default(false),
    // Global only: just the agents whose workspace or project is in one of these groups get this MCP.
    groups: z.array(name).optional(),
  })
  .superRefine((d, c) => {
    if (d.keyEnv && d.auth !== "key")
      c.addIssue({ code: "custom", message: "API key variables require API key authentication." });
    if (d.env && d.transport !== "stdio") c.addIssue({ code: "custom", message: "Child environment requires stdio." });
    if (d.scopes?.length && d.auth !== "oauth" && d.auth !== "auto")
      c.addIssue({ code: "custom", message: "Scopes require Browser OAuth." });
    if (d.oauthClient && d.auth !== "oauth")
      c.addIssue({ code: "custom", message: "Manual clients require Browser OAuth." });
    if (
      d.transport === "stdio"
        ? d.auth === "oauth" || d.auth === "auto"
        : !validUrl(d.target) && !d.target.match(reference)
    )
      c.addIssue({
        code: "custom",
        message: "Use an HTTP(S) URL without credentials or a local command with None or API key.",
      });
  });
export function validUrl(s: string) {
  try {
    const u = new URL(s);
    return ["https:", "http:"].includes(u.protocol) && !u.username && !u.password;
  } catch {
    return false;
  }
}
export type Definition = z.infer<typeof definition>;
// Global only: an external redirect URI in front of a listener on host:port, e.g. behind a reverse proxy.
export const oauthCallback = z.strictObject({
  url: z.string().refine(validUrl, "Enter an HTTP(S) callback URL."),
  host: z.string().trim().min(1).default("127.0.0.1"),
  port: z.number().int().min(1024).max(65535),
  // The path the listener receives. Defaults to the path of url; set "/" when a proxy strips its prefix.
  path: z.string().startsWith("/").optional(),
});
export type OAuthCallback = z.infer<typeof oauthCallback>;
// Global only: a named set of projects and workspaces. A workspace's own group wins over its project's.
export const group = z.strictObject({
  name: z.string().regex(/^[a-zA-Z0-9-]+$/, "Use letters, digits or hyphens in the group ID."),
  displayName: z.string().trim().min(1, "Enter a group name.").optional(),
  projects: z.array(z.string().min(1)).default([]),
  workspaces: z.array(z.string().min(1)).default([]),
});
export type Group = z.infer<typeof group>;
export const defaultGroups: Group[] = [
  { name: "work", displayName: "Work", projects: [], workspaces: [] },
  { name: "personal", displayName: "Personal", projects: [], workspaces: [] },
];
export const groupName = (g: Group) => g.displayName ?? g.name;
// Scopes: "" is global, an absolute path is a project root, and "workspace:<id>" is one workspace.
const workspacePrefix = "workspace:";
export const workspaceScope = (id: string) => workspacePrefix + id;
export const workspaceId = (scope: string) =>
  scope.startsWith(workspacePrefix) ? scope.slice(workspacePrefix.length) : undefined;
export const scopeKind = (scope: string) => (!scope ? "global" : workspaceId(scope) ? "workspace" : "project");
export const config = z
  .strictObject({
    servers: z.array(definition).default([]),
    disabled: z.array(name).default([]),
    // Global only: "search" gives agents mcp_search and mcp_call instead of every MCP tool.
    toolMode: z.enum(["all", "search"]).optional(),
    oauthCallback: oauthCallback.optional(),
    // Global config only: gives agents tools to manage MCPs.
    agentTools: z.boolean().optional(),
    // Global only: serves the global MCPs to local clients over Streamable HTTP on 127.0.0.1.
    endpoint: z
      .strictObject({
        port: z.number().int().min(1024).max(65535),
        keyFile: z.string().trim().min(1).optional(),
        // Defaults to toolMode; "all" suits clients that discover tools by name or schema.
        tools: z.enum(["all", "search"]).optional(),
        // Groups (ID or name) whose MCPs it also serves. Absent serves only the MCPs for everyone.
        groups: z.array(z.string().trim().min(1)).optional(),
      })
      .optional(),
    // Global only. Absent means the starting groups, Work and Personal.
    groups: z.array(group).optional(),
  })
  .refine((v) => new Set(v.servers.map((s) => s.name)).size === v.servers.length)
  .superRefine((v, c) => {
    const groups = v.groups ?? [];
    if (new Set(groups.map((g) => g.name)).size !== groups.length)
      c.addIssue({ code: "custom", message: "Each group needs its own ID." });
    const members = groups.flatMap((g) => [...g.projects, ...g.workspaces.map(workspaceScope)]);
    if (new Set(members).size !== members.length)
      c.addIssue({ code: "custom", message: "A project or workspace can be in one group only." });
  });
const row = z.object({
  server: definition,
  scope: z.string(),
  id: z.string(),
  trusted: z.boolean(),
  disabled: z.boolean(),
  status: z.string(),
  tools: z.array(z.string()),
  signIn: z.string().optional(),
  signInCancelled: z.boolean().optional(),
  // Why the last sign-in failed, in plain words (never a link, code or token).
  signInFailure: z.string().optional(),
  // It holds sign-in tokens, so its sign-in card tells how it went and the trust card stays short.
  signedIn: z.boolean().optional(),
});
export type Row = z.infer<typeof row>;
export const attention = defineRpc({
  name: "mcp-proxy.attention",
  input: z.object({}),
  output: z.object({ count: z.number() }),
});
export const read = defineRpc({
  name: "mcp-proxy.read",
  input: z.object({ scope: z.string(), overview: z.boolean().optional() }),
  output: z.object({
    projects: z.array(z.string()),
    unnamedKeys: z.record(z.string(), z.string()),
    projectNames: z.record(z.string(), z.string()),
    rows: z.array(row),
    disabled: z.array(name),
    activity: z.array(z.string()),
    errors: z.array(z.string()),
    callback: z.string().optional(),
    groups: z.array(group).default([]),
    // Workspaces that have MCPs or a group, plus the one asked for: name, project root and the group it is in.
    workspaces: z
      .record(z.string(), z.object({ name: z.string(), project: z.string(), group: z.string().optional() }))
      .default({}),
    // The group agents in the selected project or workspace are in.
    group: z.string().optional(),
  }),
});
export const change = defineRpc({
  name: "mcp-proxy.change",
  input: z.object({
    action: z.enum([
      "save",
      "trust",
      "remove",
      "hide",
      "restore",
      "connect",
      "disconnect",
      "login",
      "finishLogin",
      "cancelLogin",
      "disable",
      "enable",
      "setGroup",
      "addGroup",
      "renameGroup",
      "removeGroup",
    ]),
    scope: z.string(),
    name,
    id: z.string().optional(),
    server: definition.optional(),
    key: z.string().optional(),
    clientSecret: z.string().trim().min(1).nullable().optional(),
    callback: z.string().optional(),
    // setGroup: the group to put the scope in, or null to take it out. addGroup and renameGroup: the display name.
    group: z.string().nullable().optional(),
  }),
  output: z.object({ url: z.string().optional(), cancelled: z.boolean().optional() }),
});

// For an attention consumer (one row per pending sign-in): a fresh sign-in link per press, or finish from a pasted
// callback, and cancel when the row is removed. The input holds only the connection ID.
export const signInLink = defineRpc({
  name: "mcp-proxy.sign-in-link",
  input: z.object({ id: z.string(), callback: z.string().optional() }),
  output: z.object({ url: z.string().optional() }),
});
export const cancelSignIn = defineRpc({
  name: "mcp-proxy.cancel-sign-in",
  input: z.object({ id: z.string() }),
  output: z.object({ cancelled: z.boolean() }),
});

export const signInCard = {
  kind: "sign-in",
  version: 1,
  schema: z.object({ scope: z.string(), name, title: z.string(), url: z.string() }),
};

// An agent's request to trust a project or workspace MCP it added. The button trusts only this exact definition.
export const trustCard = {
  kind: "trust",
  version: 1,
  schema: z.object({ scope: z.string(), name, title: z.string(), id: z.string() }),
};
// An agent's request to put its workspace or project in a group. Only the user's click does it.
export const groupCard = {
  kind: "group",
  version: 1,
  schema: z.object({ scope: z.string(), title: z.string(), group: z.string(), groupTitle: z.string() }),
};

export function toolPrefix(server: string) {
  return (
    server
      .toLowerCase()
      .replace(/-/g, "_")
      .replace(/^(?=[^a-z])/, "m_") + "_"
  ).slice(0, 55);
}

// Preserve simple names, and distinguish names that would collide after normalization.
export function toolName(server: string, tool: string) {
  const raw = server + "_" + tool;
  if (/^[a-z][a-z0-9_]{0,63}$/.test(raw)) return raw;
  let hash = 2166136261;
  for (let i = 0; i < raw.length; i++) hash = Math.imul(hash ^ raw.charCodeAt(i), 16777619);
  const normalized = raw
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, "_")
    .replace(/^(?=[^a-z])/, "m_");
  return normalized.slice(0, 55) + "_" + (hash >>> 0).toString(16);
}
