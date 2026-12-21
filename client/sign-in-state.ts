import { loopback, type Row } from "../shared/contracts";

export type SignInView = {
  text: string;
  tone: "success" | "muted" | "warning";
  connected: boolean;
  // This card's link is the open one: it offers the page and Cancel.
  waiting: boolean;
  // The sign-in ended without connecting: it offers a new link.
  retry: boolean;
  cancelled: boolean;
  // The redirect is loopback, so the browser may not reach this computer: the user pastes the address it ended on.
  paste: boolean;
};

// What a sign-in card shows for its MCP's row. `url` is the link this card holds; undefined row with loaded data
// means the MCP was removed.
export function signInView(row: Row | undefined, loaded: boolean, url: string): SignInView {
  const status = !loaded ? "" : (row?.status ?? "Removed");
  const connected = status === "Connected";
  const waiting = status === "Signing in" && row?.signIn === url;
  const replaced = status === "Signing in" && !waiting;
  const retry = status === "Sign in required";
  const cancelled = retry && !!row?.signInCancelled;
  const failure = retry && !cancelled ? row?.signInFailure : undefined;
  const text = connected
    ? "Connected · " + row!.tools.length + (row!.tools.length === 1 ? " tool" : " tools")
    : waiting
      ? "Waiting for you to sign in"
      : replaced
        ? "A newer sign-in link replaced this one"
        : cancelled
          ? "Sign-in cancelled"
          : failure
            ? "Sign-in failed: " + failure
            : retry
              ? "The link expired or the sign-in ended"
              : status === "Removed"
                ? "This MCP was removed"
                : status;
  return {
    text,
    tone: connected ? "success" : waiting || replaced || cancelled || !status ? "muted" : "warning",
    connected,
    waiting,
    retry,
    cancelled,
    paste: waiting && loopback(url),
  };
}

// The trust card's line once trusted. When the MCP signs in, its sign-in card follows and carries the status, so
// the trust card only says it is trusted.
export function trustedLine(row: Row) {
  const signsIn =
    row.server.auth === "oauth" ||
    !!row.signedIn ||
    !!row.signIn ||
    row.status === "Sign in required" ||
    row.status === "Signing in";
  if (signsIn) return { text: "Trusted", connected: false };
  const connected = row.status === "Connected";
  return {
    text: row.status + (connected ? " · " + row.tools.length + (row.tools.length === 1 ? " tool" : " tools") : ""),
    connected,
  };
}
