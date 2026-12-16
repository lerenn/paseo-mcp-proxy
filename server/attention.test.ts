import { expect, it } from "vitest";
import { SignInAttention } from "./attention";
import type { ProxyRuntime } from "./proxy";

// Every row variant stays short: a row with a field is the MCP's name alone, and a failed row has no field.
it("words each row variant briefly", async () => {
  const connections = new Map<string, { status: string; signInFailure?: string }>([
    ["a", { status: "Signing in" }],
    ["b", { status: "Signing in" }],
    ["c", { status: "Sign in required", signInFailure: "a long reason the provider gave that would never fit a row" }],
    ["d", { status: "Sign in required", signInFailure: "the provider did not accept it" }],
  ]);
  const attention = new SignInAttention({ connections } as unknown as ProxyRuntime, async () => ({
    status: "absent",
    reason: "not-installed",
  }));
  await attention.asked("example-mail", { id: "a", agentId: "agent-1", title: "example-mail", paste: true });
  await attention.asked("example-drive", { id: "b", title: "example-drive", paste: false });
  await attention.asked("example-calendar", { id: "c", title: "example-calendar", paste: false });
  await attention.asked("example-notes", { id: "d", title: "example-notes", paste: true });
  const rows = attention
    .items()
    .map(({ key, title, detail, action }) => ({ key, title, detail, field: !!action?.field }));
  expect(rows).toEqual([
    { key: "sign-in:example-mail", title: "example-mail", detail: undefined, field: true },
    {
      key: "sign-in:example-drive",
      title: "Sign in to example-drive",
      detail: "Agents get its tools once you sign in.",
      field: false,
    },
    {
      key: "sign-in:example-calendar",
      title: "Sign-in to example-calendar failed",
      detail: "Press Sign in to try again.",
      field: false,
    },
    {
      key: "sign-in:example-notes",
      title: "Sign-in to example-notes failed",
      detail: "Press Sign in to try again.",
      field: false,
    },
  ]);
  attention.stop();
});
