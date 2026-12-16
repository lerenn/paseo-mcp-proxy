const scheme = /^[a-z][a-z0-9+.-]*:\/\//i;

// Reads the authorization code from a pasted callback address. Forgives what copying from an address bar adds
// or drops: whitespace, quotes, a missing scheme, or only the query. Errors name the wrong part, never the value.
export function callbackCode(input: string, redirect: string, state: string) {
  const expected = new URL(redirect);
  const text = input
    .trim()
    .replace(/^["'`<]+|["'`>]+$/g, "")
    .trim();
  if (!text) throw Error("Paste the callback address from the browser's address bar.");
  let url: URL;
  try {
    if (!scheme.test(text) && /^\??[\w.~-]+=/.test(text))
      url = new URL(expected.origin + expected.pathname + (text.startsWith("?") ? text : "?" + text));
    else url = new URL(scheme.test(text) ? text : expected.protocol + "//" + text);
  } catch {
    throw Error("That isn't a callback address. Paste the whole address from the browser's address bar.");
  }
  if (url.origin !== expected.origin || url.pathname !== expected.pathname)
    throw Error(
      "That address isn't this sign-in's callback. It should start with " + expected.origin + expected.pathname + ".",
    );
  const error = url.searchParams.get("error");
  if (error)
    throw Error("The provider declined the sign-in (" + (/^[\w.-]{1,64}$/.test(error) ? error : "error") + ").");
  if (url.searchParams.get("state") !== state)
    throw Error("That callback belongs to another sign-in. Use the address from the latest sign-in.");
  const code = url.searchParams.get("code");
  if (!code) throw Error("That callback has no code. Paste the whole address from the browser's address bar.");
  return code;
}
