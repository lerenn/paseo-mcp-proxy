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
// Authorization parameters the sign-in flow owns.
const ownedParam = (key: string) =>
  ["client_id", "redirect_uri", "state", "response_type", "scope", "resource"].includes(key) ||
  key.startsWith("code_challenge");
export const callbackUrl = (port: number) => "http://localhost:" + port + "/callback";
// Where a callback listener for this redirect URI must bind, or undefined when it can't serve it.
export function loopbackBinding(redirectUri: string) {
  const u = new URL(redirectUri);
  const host = u.hostname === "localhost" ? "127.0.0.1" : u.hostname.replace(/^\[|\]$/g, "");
  if (u.protocol !== "http:" || !["127.0.0.1", "::1"].includes(host)) return undefined;
  return { host, port: Number(u.port || 80) };
}
const variable = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "Enter an environment variable name, such as MCP_TOKEN.");
export const reference = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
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
        scopes: z
          .array(z.string().regex(/^[\x21\x23-\x5b\x5d-\x7e]+$/, "Enter each scope without spaces or quotes."))
          .optional(),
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
    disabled: z.boolean().default(false),
  })
  .superRefine((d, c) => {
    if (d.keyEnv && d.auth !== "key")
      c.addIssue({ code: "custom", message: "API key variables require API key authentication." });
    if (d.env && d.transport !== "stdio") c.addIssue({ code: "custom", message: "Child environment requires stdio." });
    if (d.oauthClient && d.oauthClient.port === undefined && !d.oauthClient.redirectUri)
      c.addIssue({ code: "custom", message: "Enter a callback port or a redirect URI." });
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
      })
      .optional(),
  })
  .refine((v) => new Set(v.servers.map((s) => s.name)).size === v.servers.length);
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
    ]),
    scope: z.string(),
    name,
    id: z.string().optional(),
    server: definition.optional(),
    key: z.string().optional(),
    clientSecret: z.string().trim().min(1).nullable().optional(),
    callback: z.string().optional(),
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
