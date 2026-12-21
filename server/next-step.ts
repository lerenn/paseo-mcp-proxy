import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { PaseoApi } from "@getpaseo/client";
import type { SignInEvent } from "./connection";

// Who asked for an MCP's trust or sign-in, so the proxy can take the next step and tell that agent how it went.
// Keyed by scope and MCP ID, which survive edits to the definition. Holds names and plain words only.
type Ask = {
  // Every agent that asked while this request was open, first asker first. Each one hears how it ended.
  agents: string[];
  title: string;
  // trust: waiting for the user to trust it; then the proxy starts the sign-in itself. signIn: a sign-in is out.
  stage: "trust" | "signIn";
  // The end of the current sign-in the agent was told about. One message per sign-in.
  told?: SignInEvent["kind"];
  // Agents finishing this sign-in themselves (a pasted address): their tool answer already says how it ended.
  quiet?: string[];
  at: number;
};
type State = { asks: Record<string, Ask>; outbox: Array<{ agentId: string; text: string }> };
const keep = 7 * 24 * 3600 * 1000;

export function askKey(scope: string, name: string) {
  return scope + "\n" + name;
}

// What the agent reads. Names, counts and plain reasons only: never a link, code, state or token.
export function message(title: string, event: Exclude<SignInEvent, { kind: "started" | "expired" }>, search = true) {
  const tools = (n: number) => n + (n === 1 ? " tool" : " tools");
  if (event.kind === "connected")
    return (
      "MCP Proxy: the user signed in to " +
      title +
      ". It is connected with " +
      tools(event.tools) +
      (search ? ", which you can reach now through mcp_search and mcp_call" : "; agents opened from now on get them") +
      ". Continue the task that needed it."
    );
  if (event.kind === "cancelled")
    return "MCP Proxy: the user cancelled the sign-in to " + title + ". Don't start it again unless they ask.";
  return (
    "MCP Proxy: the sign-in to " +
    title +
    " failed: " +
    event.reason +
    ". The card in this chat offers a new link; don't start another sign-in unless the user asks."
  );
}

export class NextStep {
  private state: State = { asks: {}, outbox: [] };
  private paseo?: PaseoApi;
  private sending?: Promise<void>;
  constructor(
    private file: string,
    private now = Date.now,
  ) {
    try {
      const saved = JSON.parse(readFileSync(file, "utf8")) as Partial<State>;
      this.state = { asks: saved.asks ?? {}, outbox: saved.outbox ?? [] };
    } catch {}
    for (const [key, ask] of Object.entries(this.state.asks))
      if (this.now() - ask.at > keep) delete this.state.asks[key];
  }
  private save() {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    writeFileSync(this.file + ".tmp", JSON.stringify(this.state), { mode: 0o600 });
    renameSync(this.file + ".tmp", this.file);
  }
  // Any hook or RPC hands over the Paseo API; messages wait for one, then go out.
  use(paseo: PaseoApi) {
    this.paseo = paseo;
    if (this.state.outbox.length) void this.flush();
  }
  api() {
    return this.paseo;
  }
  get(key: string) {
    return this.state.asks[key];
  }
  // An agent asks for trust or a sign-in. While an earlier request for the same MCP is still open, the new agent
  // joins it, so every asker hears the outcome; a finished one starts over with this agent.
  asked(key: string, stage: Ask["stage"], agentId: string, title: string) {
    const open = this.state.asks[key];
    const agents = open && !open.told ? [...open.agents.filter((a) => a !== agentId), agentId] : [agentId];
    this.state.asks[key] = { agents, title, stage, at: this.now() };
    this.save();
  }
  forget(key: string) {
    if (!this.state.asks[key]) return;
    delete this.state.asks[key];
    this.save();
  }
  // The user trusted it. Only the first press moves on, so a double click or a second card starts nothing.
  trusted(key: string) {
    const ask = this.state.asks[key];
    if (ask?.stage !== "trust") return undefined;
    ask.stage = "signIn";
    ask.told = undefined;
    ask.at = this.now();
    this.save();
    return ask;
  }
  // A sign-in started or ended for this MCP. The asking agent hears each end once.
  signIn(key: string, event: SignInEvent, search = true) {
    const ask = this.state.asks[key];
    if (ask?.stage !== "signIn") return;
    if (event.kind === "started") {
      ask.told = undefined;
      ask.quiet = undefined;
      ask.at = this.now();
      return this.save();
    }
    if (ask.told) return;
    ask.told = event.kind;
    if (event.kind !== "expired")
      for (const agentId of ask.agents)
        if (!ask.quiet?.includes(agentId)) this.state.outbox.push({ agentId, text: message(ask.title, event, search) });
    this.save();
    void this.flush();
  }
  // The asking agent finishes the sign-in with a pasted address: its tool answer says how it went.
  finishing(key: string, agentId: string, on: boolean) {
    const ask = this.state.asks[key];
    if (ask?.stage !== "signIn" || !ask.agents.includes(agentId)) return;
    const quiet = (ask.quiet ?? []).filter((a) => a !== agentId);
    ask.quiet = on ? [...quiet, agentId] : quiet.length ? quiet : undefined;
    this.save();
  }
  // After a restart: a sign-in that finished while the proxy was down still reaches the agent.
  settled(key: string, status: string, tools: number, search = true) {
    const ask = this.state.asks[key];
    if (ask?.stage === "signIn" && !ask.told && status === "Connected")
      this.signIn(key, { kind: "connected", tools }, search);
  }
  tell(agentId: string, text: string) {
    this.state.outbox.push({ agentId, text });
    this.save();
    void this.flush();
  }
  // Sends in order. An archived or unknown agent gets nothing; the card and the MCP Proxy screen still show it.
  flush(): Promise<void> {
    if (this.sending || !this.paseo) return this.sending ?? Promise.resolve();
    const paseo = this.paseo;
    this.sending = (async () => {
      while (this.state.outbox.length) {
        const { agentId, text } = this.state.outbox[0];
        try {
          const agent = paseo.agents.ref(agentId);
          const found = await agent.refresh();
          // Queue behind a running turn (Paseo 0.21+); older hosts only know steer, which also never interrupts.
          if (found && !found.agent.archivedAt)
            await agent
              .send(text, { activeTurnBehavior: "queue" as "steer" })
              .catch(() => agent.send(text, { activeTurnBehavior: "steer" }));
        } catch {}
        this.state.outbox.shift();
        this.save();
      }
    })().finally(() => {
      this.sending = undefined;
    });
    return this.sending;
  }
}

// A trusted definition stays trusted when only the OAuth scopes it asks for change: scopes are a request the
// provider's consent page shows and the user must allow, old tokens don't gain them, and the change needs a new
// sign-in. Anything else (target, args, env, header, auth, client, redirect, authorizeParams, instructions) can change
// where the proxy connects, what it runs or what agents are told, so it needs the user's trust again.
export function keepsTrust(prev: unknown, next: unknown) {
  return stable(withoutScopes(prev)) === stable(withoutScopes(next));
}
function withoutScopes(d: unknown) {
  if (!d || typeof d !== "object") return d;
  const { scopes: _top, oauthClient, ...rest } = d as { scopes?: unknown; oauthClient?: Record<string, unknown> };
  if (!oauthClient) return rest;
  const { scopes: _client, ...client } = oauthClient;
  return { ...rest, oauthClient: client };
}
function stable(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(stable).join(",") + "]";
  if (value && typeof value === "object")
    return (
      "{" +
      Object.keys(value)
        .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
        .sort()
        .map((k) => JSON.stringify(k) + ":" + stable((value as Record<string, unknown>)[k]))
        .join(",") +
      "}"
    );
  return JSON.stringify(value);
}
