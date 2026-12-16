import { AttentionReporter, type AttentionItem, type AttentionReporterOptions } from "./call-plugin/attention";
import type { CallPlugin } from "./call-plugin/index";
import { cancelSignIn, signInLink } from "../shared/contracts";
import type { ProxyRuntime } from "./proxy";

export const SOURCE = "paseo-mcp-proxy";
export const WAITING = "Agents get its tools once you sign in.";
export const RETRY = "Press Sign in to try again.";
export const PASTE_FIELD = {
  name: "callback",
  label: "Paste the address the browser shows",
  placeholder: "Paste the address",
  secret: true,
  submitLabel: "Finish",
};

type Pending = { id: string; agentId?: string; title: string; paste: boolean };

/**
 * Hands each sign-in an agent asked for to an attention consumer (an inbox plugin such as Follow-up, through
 * `follow.attention-set`), one item per MCP. Without a consumer the call answers "absent" and nothing changes: the
 * chat card stays the way to sign in.
 *
 * An item holds only the MCP ID and plain words: its button asks for a fresh link (or finishes from a pasted callback)
 * through `signInLink`, and removing it cancels the sign-in. It clears once the MCP reads Connected, or on cancel.
 * Nothing is sent before the first sign-in, and the reporter resends only while an item is open.
 */
export class SignInAttention {
  private pending = new Map<string, Pending>();
  private used = false;
  readonly reporter: AttentionReporter;
  constructor(
    private rt: ProxyRuntime,
    call: CallPlugin,
    setTimer?: AttentionReporterOptions["setTimer"],
  ) {
    this.reporter = new AttentionReporter({ source: SOURCE, call, setTimer });
  }
  // A second ask for the same MCP names the latest agent; still one item.
  asked(name: string, entry: Pending) {
    this.pending.set(name, entry);
    return this.sync();
  }
  // A fresh link from the row: a loopback redirect now asks for the pasted address too.
  relinked(id: string, paste: boolean) {
    for (const entry of this.pending.values()) if (entry.id === id) entry.paste = paste;
    return this.sync();
  }
  forget(id: string) {
    for (const [name, entry] of this.pending) if (entry.id === id) this.pending.delete(name);
    return this.sync();
  }
  // Drops what no longer waits (connected, removed, disabled), then sends the set when it changed.
  sync() {
    for (const [name, entry] of this.pending) {
      const c = this.rt.connections.get(entry.id);
      if (!c || c.status === "Connected") this.pending.delete(name);
    }
    if (!this.used && this.pending.size === 0) return Promise.resolve();
    this.used = true;
    return this.reporter.update(this.items());
  }
  items(): AttentionItem[] {
    return [...this.pending].map(([name, entry]) => {
      const failed = !!this.rt.connections.get(entry.id)?.signInFailure;
      // Rows are short. A failed sign-in no longer waits for a code, so its row has no field; pressing Sign in brings
      // it back with the new link. Beside a field the title has room for about 18 characters and the detail for
      // none, so that row is the MCP's name, with the button and the field's placeholder saying what to do.
      const field = entry.paste && !failed;
      const title = field
        ? entry.title
        : failed
          ? "Sign-in to " + entry.title + " failed"
          : "Sign in to " + entry.title;
      const detail = field ? undefined : failed ? RETRY : WAITING;
      return {
        key: "sign-in:" + name,
        ...(entry.agentId ? { agentId: entry.agentId } : {}),
        title: title.slice(0, 120),
        ...(detail ? { detail } : {}),
        severity: "warning",
        action: {
          label: "Sign in",
          plugin: SOURCE,
          rpc: signInLink.name,
          input: { id: entry.id },
          opens: "link",
          dismissRpc: cancelSignIn.name,
          ...(field ? { field: PASTE_FIELD } : {}),
        },
      };
    });
  }
  stop() {
    this.reporter.stop();
  }
}
