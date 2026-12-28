import { randomUUID } from "node:crypto";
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
// A message for an agent. `id` is its Paseo message ID on every try, so Paseo drops a repeat of one that did arrive.
type Message = { id: string; agentId: string; text: string; at: number };
type State = { asks: Record<string, Ask>; outbox: Message[] };
type Source = "kept" | "call";
const keep = 7 * 24 * 3600 * 1000;
// The wait after a failed try doubles from the first to the last of these. The first ends before the next 3 s check.
const firstWait = 2500;
const lastWait = 5 * 60 * 1000;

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
  // Failed tries per message and API, so one that keeps failing doesn't use up the other's turn.
  private failed = new Map<string, { tries: number; next: number }>();
  private waking = { tries: 0, next: 0, busy: false };
  // `wake` calls one of the plugin's own RPCs over its own connection: that RPC's API sends what waits when no kept
  // one works, such as on Paseo 0.22 after a restart, before any hook ran.
  constructor(
    private file: string,
    private wake: () => Promise<unknown>,
    private now = Date.now,
  ) {
    try {
      const saved = JSON.parse(readFileSync(file, "utf8")) as Partial<State>;
      const outbox = saved.outbox ?? [];
      this.state = {
        asks: saved.asks ?? {},
        outbox: outbox.map((m) => ({ ...m, id: m.id ?? randomUUID(), at: m.at ?? this.now() })),
      };
      // Older versions saved no ID: keep the new one, so a restart between two tries doesn't change it.
      if (outbox.some((m) => !m.id)) this.save();
    } catch {}
    for (const [key, ask] of Object.entries(this.state.asks))
      if (this.now() - ask.at > keep) delete this.state.asks[key];
  }
  private save() {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    writeFileSync(this.file + ".tmp", JSON.stringify(this.state), { mode: 0o600 });
    renameSync(this.file + ".tmp", this.file);
  }
  // Keeps an API that lasts as long as the plugin: a hook's, or server.paseo (Paseo 0.23+). Never an RPC's, which
  // Paseo 0.23 closes when the handler returns; that one goes to during().
  use(paseo: PaseoApi) {
    this.paseo = paseo;
    void this.flush();
  }
  // The kept API, for work that outlives an RPC.
  api() {
    return this.paseo;
  }
  // Sends what still waits with an RPC's own API. The RPC awaits this, so the API is open until it ends.
  async during(paseo: PaseoApi) {
    if (!this.sending) await this.flush(paseo);
  }
  private queue(agentId: string, text: string) {
    this.state.outbox.push({ id: randomUUID(), agentId, text, at: this.now() });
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
        if (!ask.quiet?.includes(agentId)) this.queue(agentId, message(ask.title, event, search));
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
    this.queue(agentId, text);
    this.save();
    void this.flush();
  }
  // Sends what waits, in order per agent. A message leaves the outbox only when Paseo took it, when its agent is
  // archived or unknown (the card and the MCP Proxy screen still show it), or after a week. The plugin calls this
  // every few seconds, so one that failed goes out later.
  flush(call?: PaseoApi): Promise<void> {
    if (this.sending || !this.state.outbox.length) return this.sending ?? Promise.resolve();
    if (!this.paseo && !call) return this.callSelf();
    this.sending = this.sendAll(call)
      .catch((error) => console.warn("MCP Proxy: could not save its messages for agents: " + reason(error)))
      .finally(() => {
        this.sending = undefined;
        if (!call) void this.callSelf();
      });
    return this.sending;
  }
  private async callSelf() {
    const w = this.waking;
    if (!this.state.outbox.length) w.tries = w.next = 0;
    else if (!w.busy && this.now() >= w.next) {
      w.next = this.now() + wait(++w.tries);
      w.busy = true;
      // A failure needs no line of its own: the message stays in the outbox, and the next try comes.
      await this.wake()
        .catch(() => {})
        .finally(() => (w.busy = false));
    }
  }
  private async sendAll(call?: PaseoApi) {
    const waiting = new Set<string>();
    for (;;) {
      const next = this.state.outbox.find((m) => !waiting.has(m.agentId));
      if (!next) return;
      if (this.now() - next.at > keep)
        console.warn("MCP Proxy: gave up on a message for agent " + next.agentId + " after a week of failed tries");
      else if (!(await this.deliver(next, "kept", this.paseo)) && !(await this.deliver(next, "call", call))) {
        waiting.add(next.agentId);
        continue;
      }
      this.state.outbox = this.state.outbox.filter((m) => m !== next);
      for (const source of ["kept", "call"]) this.failed.delete(source + next.id);
      this.save();
    }
  }
  // True once nothing is left to do for this message.
  private async deliver({ id, agentId, text }: Message, source: Source, paseo?: PaseoApi) {
    const before = this.failed.get(source + id);
    if (!paseo || (before && this.now() < before.next)) return false;
    try {
      const agent = paseo.agents.ref(agentId);
      const found = await agent.refresh();
      if (!found) console.warn("MCP Proxy: dropped a message for agent " + agentId + ", which Paseo doesn't know");
      if (!found || found.agent.archivedAt) return true;
      // Queue behind a running turn (Paseo 0.21+). Older hosts refuse the word before anything is sent and only know
      // steer, which also never interrupts. After any other error the message may have arrived, so don't send it twice.
      await agent.send(text, { activeTurnBehavior: "queue" as "steer", messageId: id }).catch((error) => {
        if ((error as Error | undefined)?.name !== "ZodError") throw error;
        return agent.send(text, { activeTurnBehavior: "steer", messageId: id });
      });
      return true;
    } catch (error) {
      const tries = (before?.tries ?? 0) + 1;
      this.failed.set(source + id, { tries, next: this.now() + wait(tries) });
      if (tries === 1)
        console.warn("MCP Proxy: a message for agent " + agentId + " didn't go out, trying again: " + reason(error));
      return false;
    }
  }
}
function wait(tries: number) {
  return Math.min(firstWait * 2 ** (tries - 1), lastWait);
}
function reason(error: unknown) {
  return error instanceof Error ? error.message : String(error);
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
