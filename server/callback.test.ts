import { expect, it } from "vitest";
import { callbackCode } from "./callback";
import { Login } from "./oauth";

const redirect = "http://127.0.0.1:43210/callback";
const state = "example-state";
const full = redirect + "?code=example-code&state=" + state;

it("reads the code from the whole callback address", () => {
  expect(callbackCode(full, redirect, state)).toBe("example-code");
});

it.each([
  ["surrounding whitespace and a newline", "  " + full + "\n"],
  ["double quotes", '"' + full + '"'],
  ["single quotes", "'" + full + "'"],
  ["angle brackets", "<" + full + ">"],
  ["no scheme", full.replace("http://", "")],
  ["only the query", "?code=example-code&state=" + state],
  ["only the query without ?", "code=example-code&state=" + state],
  ["extra parameters", full + "&iss=https%3A%2F%2Facme.example"],
])("forgives %s", (_name, value) => {
  expect(callbackCode(value, redirect, state)).toBe("example-code");
});

it("treats localhost and 127.0.0.1 as different hosts only when the redirect does", () => {
  const local = "http://localhost:43210/callback";
  expect(callbackCode("localhost:43210/callback?code=example-code&state=" + state, local, state)).toBe("example-code");
});

it.each([
  ["", /Paste the callback address/],
  ["   ", /Paste the callback address/],
  ["not a url at all", /isn't a callback address/],
  [redirect + "?state=" + state, /has no code/],
  [redirect + "?code=example-code", /another sign-in/],
  [redirect + "?code=example-code&state=other", /another sign-in/],
  ["http://127.0.0.1:43211/callback?code=example-code&state=" + state, /isn't this sign-in's callback/],
  ["https://acme.example/callback?code=example-code&state=" + state, /isn't this sign-in's callback/],
  [redirect + "?error=access_denied&state=" + state, /declined.*access_denied/],
])("says which part is wrong for %j without echoing it", (value, message) => {
  let error: unknown;
  try {
    callbackCode(value, redirect, state);
  } catch (e) {
    error = e;
  }
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toMatch(message);
  expect((error as Error).message).not.toContain("example-code");
  if (value.trim()) expect((error as Error).message).not.toContain(value.trim());
});

it("says a sign-in expired when none is pending", async () => {
  const login = new Login({}, () => {});
  await expect(login.finish(full)).rejects.toThrow(/expired or was cancelled/);
});
