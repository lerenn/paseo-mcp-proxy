# Paseo MCP Proxy

[Website](https://mcp-proxy.paseo.lerenn.dev/) · [Getting started](https://mcp-proxy.paseo.lerenn.dev/getting-started.html) · [Configuration](https://mcp-proxy.paseo.lerenn.dev/reference.html)

Share MCP connections between agents while the Paseo plugin is running. Requires Paseo 0.17 or newer. From this directory, run `npm ci` and then `paseo plugin install "$PWD"` for a local installation. The directory must include the installed MCP SDK when Paseo compiles the plugin.

Open **MCP Proxy** from the sidebar or Command Center. Overview lists every server with its scope badge. Select a row to manage its scope or open **MCPs** and use the top-right selector, then **Add MCP**. Use `disabledTools` in config.json to disable individual tools. **Overview** shows connection health and **Activity** shows the last 100 events across scopes, filtered by selection. Arguments, results and credentials are excluded from activity.

The sidebar badge counts enabled MCPs that need sign-in. Under **MCPs → More → Disable on this daemon**, pause a connection without changing any configuration file. **Enable** resumes it. Local preferences persist per scope and MCP ID in the plugin’s private data.

Use **Agent instructions** in the MCP editor to describe when to use a connection in up to 500 characters. The optional `instructions` field is stored in the definition. Each new interactive session receives the guidance once with a tool prefix and example if the MCP contributes tools. Project overrides replace global guidance. Keep secrets out of instructions.
## Configuration

- Global settings live in `~/.paseo/plugins/lerenn/mcp-proxy/config.json`. Set `PASEO_HOME` to change the daemon home.
- Project settings live in `<project root>/.paseo/plugins/mcp-proxy/config.json`. Paseo workspaces sharing a project root share its configuration.
- The UI and file use the same schema. This project example hides a global server called `billing` and defines two servers.

```json
{
  "disabled": ["billing"],
  "servers": [
    {
      "name": "docs",
      "transport": "http",
      "target": "https://example.org/mcp",
      "auth": "oauth",
      "disabledTools": ["delete_page"]
    },
    {
      "name": "local",
      "transport": "stdio",
      "target": "/usr/local/bin/example-mcp",
      "args": ["--readonly"],
      "auth": "key",
      "header": "EXAMPLE_API_KEY"
    }
  ]
}
```

The UI generates a stable `name` ID from `displayName`. Spaces and punctuation become a single hyphen. Existing IDs stay unchanged when you edit the display name. The UI defaults to `auto`, which tries Streamable HTTP and falls back to legacy SSE at the same URL on HTTP 400, 404, 405 or 415 during initialization. Use `http` for Streamable HTTP, `sse` for legacy SSE and `stdio` for a local executable. Local commands run directly on the daemon host with the project's working directory for project servers. Use an absolute executable path when possible.

Servers inherit by name. A project entry replaces the global entry even while awaiting trust. Set `disabled: true` on an entry to pause it. Removing an override restores inheritance unless hidden. Malformed configuration blocks tool injection for the affected scope.

Review each discovered project definition in **MCPs** before trusting it. Approval is bound to the project path and parsed definition. Editing a definition through **Save and trust** grants approval. A changed file definition requires separate approval unless already trusted. Trusting a command allows it to execute with daemon privileges. Approval covers the command and its arguments, not changes to executable contents.

## Authentication

- `auto` is the default for new remote MCPs in the UI. It tries anonymous access or reuses saved OAuth tokens for this definition. After a 401 or 403, choose Sign in or Enter API key according to the challenge. An API key switches the definition to explicit key authentication.
- `none` is the default.
- `key` uses a write-only UI value. The default HTTP header is `Authorization` with a Bearer prefix. Other headers receive the raw value. For stdio, `header` names the environment variable.
- `oauth` uses browser authorization with PKCE and dynamic client registration. Choose **Sign in** and select the default browser or the Paseo desktop browser. Paseo opens the browser on the selected daemon’s workspace so supported desktop clients route traffic through that daemon. If it has no visible workspace, sign-in opens the selected project or the first registered project for Global. If the browser cannot reach the temporary loopback callback, paste the complete redirect URL into **Callback URL** and choose **Finish sign-in** within five minutes. Keep that URL private. The SDK refreshes tokens on authentication challenges when a refresh token is available. Sign in again if authorization is revoked.

Keys, OAuth data and approvals are stored in `$PASEO_HOME/plugin-data/lerenn/paseo-mcp-proxy/private.json` with mode 0600. This file is unencrypted. Keep secrets out of configuration URLs and arguments. Use HTTPS for remote servers.

## Lifecycle

Global and previously trusted project connections start with the plugin. The screen and workspace and agent hooks discover additional projects. The proxy checks files every three seconds, retries failed connections with exponential backoff up to one minute, and refreshes tool lists every minute and on MCP notifications.

Paseo attaches tools when opening an interactive session. Discovery gets up to three seconds during open. Reopen the session for newly available tools. Calls recheck the current definition, trust and tool availability. Changes do not cancel already dispatched operations. Calls are never automatically replayed by the proxy after a connection failure.

Tools use names like `docs_search`. Names outside Paseo's allowed format are normalized with a hash suffix. Existing session tool names take priority. Unsupported JSON schemas fall back to an object input validated by the upstream server.

Run `npm run typecheck` and `npm test` locally. Tests use loopback servers and a child process.
