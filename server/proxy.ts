import { setTimeout, clearTimeout } from "node:timers";
import type { AgentToolDefinition } from "@getpaseo/plugin/server";
import { z } from "zod";
import { toolPrefix, toolName, type Row } from "../shared/contracts";
import { EnvironmentError } from "./environment";
import { Connection } from "./connection";
import { Callbacks } from "./oauth";
import { digest, Store } from "./store";

export class ProxyRuntime {
  projects = new Set<string>();
  activity: string[] = [];
  connections = new Map<string, Connection>();
  callbacks = new Callbacks(() => {
    try {
      return this.store.load("").oauthCallback;
    } catch {}
  });
  constructor(readonly store: Store) {
    this.projects = store.trustedProjects();
  }
  log(scope: string, name: string, message: string) {
    this.activity.unshift([new Date().toISOString(), scope || "Global", name, message].join(" · "));
    this.activity.length = Math.min(100, this.activity.length);
  }
  remove(id: string) {
    this.connections.get(id)?.close();
    this.connections.delete(id);
  }
  close() {
    for (const id of this.connections.keys()) this.remove(id);
  }
  reconcile(scope: string, all = false) {
    const rows: Row[] = [];
    const errors: string[] = [];
    const active = new Set<string>();
    let disabled: string[] = [];
    const roots = new Set(["", ...(all ? this.projects : scope ? [scope] : [])]);
    for (const root of roots) {
      try {
        const config = this.store.load(root);
        const env = this.store.environment(root);
        if (root === scope) disabled = config.disabled;
        for (const server of config.servers) {
          const id = digest(root, server);
          const disabled = this.store.isDisabled(root, server);
          const disconnected = this.store.isDisconnected(root, server);
          let connection: Connection | undefined;
          let trusted = !root;
          let problem = "";
          try {
            trusted = trusted || this.store.trusted(this.store.approval(root, server, env));
            if (trusted && !disabled && !disconnected) {
              const resolved = env.resolve(server);
              const fingerprint = digest(resolved);
              connection = this.connections.get(id);
              if (connection && connection.fingerprint !== fingerprint) {
                this.remove(id);
                connection = undefined;
              }
              if (!connection) {
                connection = new Connection(
                  resolved.server,
                  root,
                  this.store.secret(root, server, resolved.server),
                  () => this.store.persist(),
                  (msg) => this.log(root, server.name, msg),
                  fingerprint,
                  resolved.key,
                  resolved.clientSecret,
                  this.callbacks,
                );
                this.connections.set(id, connection);
              }
              active.add(id);
              void connection.refresh();
            }
          } catch (error) {
            if (!(error instanceof EnvironmentError)) throw error;
            problem = error.message;
          }
          rows.push({
            scope: root,
            id,
            server,
            trusted,
            disabled,
            status:
              problem ||
              (!trusted
                ? "Trust required"
                : disabled
                  ? "Disabled"
                  : disconnected
                    ? "Disconnected"
                    : (connection?.status ?? "Connecting")),
            tools: connection?.tools.map((t) => t.name) ?? [],
          });
        }
      } catch {
        errors.push("Cannot read " + (root || "global") + " configuration. Check config.json.");
      }
    }
    for (const [id, c] of this.connections) if (roots.has(c.scope) && !active.has(id)) this.remove(id);
    return {
      rows,
      errors,
      disabled,
      projects: [...this.projects],
      activity: this.activity.filter((a) => a.includes(" · Global · ") || (scope && a.includes(" · " + scope + " · "))),
    };
  }
  attentionCount() {
    return [...this.connections.values()].filter(
      (c) => c.status === "Sign in required" || c.status === "Authentication required",
    ).length;
  }
  effective(scope: string) {
    const { rows, errors, disabled } = this.reconcile(scope);
    if (errors.length) return [];
    return rows.filter(
      (r) =>
        r.scope || (!disabled.includes(r.server.name) && !rows.some((p) => p.scope && p.server.name === r.server.name)),
    );
  }
  async session(scope: string, taken: Set<string>) {
    const result: AgentToolDefinition[] = [];
    const instructions: string[] = [];
    const rows = this.effective(scope);
    let timer: NodeJS.Timeout | number | undefined;
    try {
      await Promise.race([
        Promise.all(rows.map((r) => this.connections.get(r.id)?.refresh())),
        new Promise((resolve) => {
          timer = setTimeout(resolve, 3000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
    for (const row of rows) {
      const d = row.server;
      const endpoint = this.connections.get(row.id)?.d;
      if (!endpoint) continue;
      const start = result.length;
      for (const tool of this.connections.get(row.id)?.tools ?? []) {
        if (d.disabledTools.includes(tool.name)) continue;
        const name = toolName(d.name, tool.name);
        if (taken.has(name)) continue;
        taken.add(name);
        let input: z.ZodType;
        try {
          input = z.fromJSONSchema(tool.inputSchema as Parameters<typeof z.fromJSONSchema>[0]);
          z.toJSONSchema(input);
        } catch {
          input = z.looseObject({});
        }
        result.push({
          name,
          description: tool.description || name,
          input,
          execute: async (args, { signal }) => {
            // Toggling a sibling tool changes the approval digest but keeps this endpoint.
            const current = this.effective(scope).find(
              (r) =>
                r.trusted &&
                r.scope === row.scope &&
                !r.disabled &&
                !r.server.disabledTools.includes(tool.name) &&
                this.store.endpoint(r.scope, r.server) === this.store.endpoint(row.scope, d),
            );
            const c = current && this.connections.get(current.id);
            if (
              !c?.client ||
              this.store.endpoint(row.scope, endpoint) !== this.store.endpoint(row.scope, c.d) ||
              !c.tools.some((t) => t.name === tool.name)
            )
              return { isError: true, text: "MCP tool unavailable. Refresh the session." };
            try {
              const response = await c.client.callTool(
                { name: tool.name, arguments: args as Record<string, unknown> },
                undefined,
                { signal },
              );
              this.log(scope, d.name, tool.name + (response.isError ? " failed" : " succeeded"));
              return {
                text: JSON.stringify(response.content),
                structuredContent: response.structuredContent,
                isError: !!response.isError,
              };
            } catch (error) {
              c.checkAuthentication(error);
              this.log(scope, d.name, tool.name + " failed");
              return { isError: true, text: "MCP call failed or cancelled." };
            }
          },
        });
      }
      if (result.length > start && d.instructions) {
        instructions.push(
          `MCP ${d.name} (tools beginning with ${toolPrefix(d.name)}, e.g. ${result[start].name})\n${d.instructions}`,
        );
      }
    }
    return { tools: result, instructions };
  }
}
