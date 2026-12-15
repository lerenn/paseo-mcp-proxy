import { lstatSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { reference, validUrl, type Definition } from "../shared/contracts";

export class EnvironmentError extends Error {}

function dotenv(path: string) {
  try {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return Object.create(null);
    if (!stat.isFile() || stat.size > 1024 * 1024) throw Error();
    return Object.assign(Object.create(null), parseEnv(readFileSync(path, "utf8")));
  } catch {
    throw new EnvironmentError("Cannot read MCP Proxy .env");
  }
}

// Load only the requested names. Never merge a whole environment into a subprocess.
export function environment(globalFile: string, projectFile?: string) {
  let global: NodeJS.ProcessEnv | undefined, project: NodeJS.ProcessEnv | undefined;
  const projectValues = () => (project ??= projectFile ? dotenv(projectFile) : Object.create(null));
  function lookup(name: string) {
    const value = process.env[name] ?? projectValues()[name] ?? (global ??= dotenv(globalFile))[name];
    if (!value) throw new EnvironmentError("Missing environment variable: " + name);
    return value;
  }
  const expand = (value: string) => value.replace(reference, (_, name) => lookup(name));
  return {
    // Repository changes must not silently redirect approved credentials or replace a command.
    projectInputs(d: Definition) {
      if (!projectFile) return [];
      const fields = [d.target, ...d.args, ...Object.values(d.env ?? {}), d.oauthClient?.id ?? ""];
      return fields.flatMap((field) => Array.from(field.matchAll(reference), (m) => [m[1], projectValues()[m[1]]]));
    },
    resolve(d: Definition) {
      const target = expand(d.target);
      if (!target.trim() || (d.transport !== "stdio" && !validUrl(target)))
        throw new EnvironmentError("Invalid resolved MCP target");
      const server: Definition = { ...d, target, args: d.args.map(expand) };
      if (d.env) server.env = Object.fromEntries(Object.entries(d.env).map(([k, v]) => [k, expand(v)]));
      if (d.oauthClient) server.oauthClient = { ...d.oauthClient, id: expand(d.oauthClient.id) };
      const key = d.keyEnv ? lookup(d.keyEnv) : undefined;
      const clientSecret = d.oauthClient?.secretEnv ? lookup(d.oauthClient.secretEnv) : undefined;
      return { server, key, clientSecret };
    },
  };
}
