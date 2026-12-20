import { expect, it } from "vitest";
import type { Row } from "../shared/contracts";
import { signInView, trustedLine } from "./sign-in-state";

const loop = "https://id.example.com/authorize?redirect_uri=" + encodeURIComponent("http://localhost:3118/callback");
const shared =
  "https://id.example.com/authorize?redirect_uri=" + encodeURIComponent("https://dev-box.example.ts.net/cb");
const row = (over: Partial<Row> = {}, auth: "oauth" | "auto" | "none" = "oauth"): Row =>
  ({
    server: { name: "docs", transport: "http", target: "https://docs.example.com/mcp", auth },
    scope: "",
    id: "docs",
    trusted: true,
    disabled: false,
    status: "Signing in",
    tools: [],
    ...over,
  }) as Row;

it("offers the paste field only on the open link of a loopback sign-in", () => {
  expect(signInView(row({ signIn: loop }), true, loop)).toMatchObject({ waiting: true, paste: true });
  expect(signInView(row({ signIn: shared }), true, shared)).toMatchObject({ waiting: true, paste: false });
  // A card whose link a newer one replaced, or a finished sign-in, has nothing to paste into.
  expect(signInView(row({ signIn: loop + "&n=2" }), true, loop)).toMatchObject({
    paste: false,
    text: "A newer sign-in link replaced this one",
  });
  expect(signInView(row({ status: "Connected", tools: ["a"] }), true, loop)).toMatchObject({
    paste: false,
    text: "Connected · 1 tool",
    tone: "success",
  });
});

it("says why a sign-in failed, and tells a cancel or an expired link apart", () => {
  const ended = (over: Partial<Row>) => signInView(row({ status: "Sign in required", ...over }), true, loop);
  expect(ended({ signInFailure: "the provider declined the sign-in (access_denied)" })).toMatchObject({
    retry: true,
    text: "Sign-in failed: the provider declined the sign-in (access_denied)",
    tone: "warning",
  });
  expect(ended({ signInCancelled: true })).toMatchObject({ cancelled: true, text: "Sign-in cancelled" });
  expect(ended({}).text).toBe("The link expired or the sign-in ended");
  expect(signInView(undefined, true, loop).text).toBe("This MCP was removed");
});

it("keeps the trust card to Trusted when a sign-in card carries the status", () => {
  for (const r of [
    row({ status: "Signing in" }),
    row({ status: "Connected", tools: ["a", "b"] }),
    row({ status: "Connected", tools: ["a"], signedIn: true }, "auto"),
    row({ status: "Sign in required" }, "auto"),
  ])
    expect(trustedLine(r).text).toBe("Trusted");
  // No sign-in follows: the trust card says how it connected.
  expect(trustedLine(row({ status: "Connected", tools: ["a", "b"] }, "none"))).toEqual({
    text: "Connected · 2 tools",
    connected: true,
  });
  expect(trustedLine(row({ status: "Connected", tools: ["a"] }, "auto")).text).toBe("Connected · 1 tool");
});
