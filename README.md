# Paseo MCP Proxy

[Website](https://mcp-proxy.paseo.lerenn.dev/) · [Getting started](https://mcp-proxy.paseo.lerenn.dev/getting-started.html) · [Configuration](https://mcp-proxy.paseo.lerenn.dev/reference.html)

Share MCP connections between agents while the Paseo plugin is running. Requires Paseo 0.17 or newer. From this directory, run `npm ci` and then `paseo plugin install "$PWD"` for a local installation. The directory must include the installed MCP SDK when Paseo compiles the plugin.

Open **MCP Proxy** from the sidebar or Command Center. Overview lists every server with its scope badge. Select a row to manage its scope or open **MCPs** and use the top-right selector, then **Add MCP**. Use `disabledTools` in config.json to disable individual tools. **Overview** shows connection health and **Activity** shows the last 100 events across scopes, filtered by selection. Arguments, results and credentials are excluded from activity.

**Disconnect** closes the connection and stops retries on this daemon until you select **Reconnect**. Saved credentials and shared definitions stay intact. The disconnected MCP remains visible in Overview and supplies no tools.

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
- `oauth` uses browser authorization with PKCE and defaults to dynamic client registration. Choose **Sign in** and select the default browser or the Paseo desktop browser. Paseo opens the browser on the selected daemon’s workspace so supported desktop clients route traffic through that daemon. If it has no visible workspace, sign-in opens the selected project or the first registered project for Global. If the browser cannot reach the temporary loopback callback, paste the complete redirect URL into **Callback URL** and choose **Finish sign-in** within five minutes. Keep that URL private. The SDK refreshes tokens on authentication challenges when a refresh token is available. Sign in again if authorization is revoked. If the provider refuses registration with 401 or 403, sign-in says that it only allows approved apps; use a manual client if you have an app registered with it.

For a pre-registered app, choose **Browser OAuth → Manual client**. Register the displayed callback (default `http://localhost:43127/callback`) and enable PKCE with S256. Enter the client ID and, only for confidential clients, the client secret. Save and sign in. Use a different registered port for simultaneous sign-ins. The definition contains `oauthClient` with `id` and `port`. The secret stays in private daemon storage. Enter it separately on each daemon and after changing the MCP ID, endpoint or client ID. Other edits, such as the port, keep it but need a new sign-in. Leaving it blank preserves an existing secret for the same client and endpoint. Clearing or replacing it requires a new sign-in.

Keys, OAuth data and approvals are stored in `$PASEO_HOME/plugin-data/lerenn/paseo-mcp-proxy/private.json` with mode 0600. This file is unencrypted. Keep secrets out of configuration URLs and arguments. Use HTTPS for remote servers.

## Lifecycle

Global and previously trusted project connections start with the plugin. The screen and workspace and agent hooks discover additional projects. The proxy checks files every three seconds, retries failed connections with exponential backoff up to one minute, and refreshes tool lists every minute and on MCP notifications.

Paseo attaches tools when opening an interactive session. Discovery gets up to three seconds during open. Reopen the session for newly available tools. Calls recheck the current definition, trust and tool availability. Changes do not cancel already dispatched operations. Calls are never automatically replayed by the proxy after a connection failure.

Tools use names like `docs_search`. Names outside Paseo's allowed format are normalized with a hash suffix. Existing session tool names take priority. Unsupported JSON schemas fall back to an object input validated by the upstream server.

### Search mode

Large MCPs can add hundreds of tool schemas to every session. Set `"toolMode": "search"` in the global config.json to attach two tools instead:

- `mcp_search` takes keywords and returns up to 10 matching tools, best match first, with their name, MCP, description and input schema. Keywords match tool names, MCP IDs and descriptions. Its description carries each MCP's agent instructions, so no separate guidance is added.
- `mcp_call` takes a tool `name` from `mcp_search` and its `arguments`, with the same rechecks and activity logging as a direct tool.

Both resolve tools when called, so an MCP connected or signed in after the session opened works without reopening it. The default `"all"` attaches every tool as before. Project configuration files ignore `toolMode`.

### Local endpoint

Other MCP clients on the daemon host (a terminal coding agent, an editor) can use the same global MCPs. Add `endpoint` to the global config.json:

```json
{ "endpoint": { "port": 43200 }, "servers": [] }
```

The proxy then serves a Streamable HTTP MCP server at `http://127.0.0.1:43200/mcp`, bound to loopback only. Requests need `Authorization: Bearer <key>`. On first start the proxy writes a random key to `$PASEO_HOME/plugin-data/lerenn/paseo-mcp-proxy/endpoint.key` with mode 0600. Set `keyFile` to use another file; relative paths resolve beside config.json. The key file must be a regular file of the user running Paseo, not a symlink, with mode 0600 or tighter, and hold at least 16 characters; otherwise the endpoint stays off and Activity says why. The key never appears in config.json or the activity log.

The endpoint offers the effective global MCPs with the same names, trust, `disabled` and `disabledTools` rules and rechecks as session tools, and each MCP's instructions as server instructions. Each listed MCP tool carries `_meta` with `paseo-mcp-proxy/server` (the MCP ID) and `paseo-mcp-proxy/tool` (the upstream tool name), so clients can group tools without parsing names; `mcp_search` and `mcp_call` have none. Project MCPs are not exposed. Results pass through as the MCP returned them (content, structured content, error flag). Calls appear in the activity log with `via endpoint`. Each request reads the current tool list, so clients see changes on their next list. Removing `endpoint` closes the server; changing the port or key file restarts it. A busy port is retried every three seconds; the activity log notes it once and again when the endpoint is back. The endpoint follows `toolMode` unless `endpoint.tools` sets `"all"` or `"search"`; use `"all"` for clients that find tools by name or schema. Project configuration files ignore `endpoint`.

Run `npm run typecheck` and `npm test` locally. Tests use loopback servers and a child process.

## Environment variables

In **Add MCP** or **Edit**, choose **API key → Environment variable** or **Browser OAuth → Manual client → Environment variable**. Enter a variable name such as `SERVICE_KEY`. To supply a client ID from the environment, enter `${SERVICE_CLIENT_ID}` in **Client ID**.

Each daemon looks up variables in this order, stopping at the first definition.

1. The daemon process environment (including Kubernetes Secret variables).
2. For a project MCP, `<project root>/.paseo/plugins/mcp-proxy/.env`.
3. `$PASEO_HOME/plugins/lerenn/mcp-proxy/.env`, normally `~/.paseo/plugins/lerenn/mcp-proxy/.env`.

Use plain `NAME=value` lines. Keep files private (mode 0600) and exclude them from Git before adding credentials. These are regular files beside the plugin configs. The workspace root .env is not read. No shell evaluation or recursive substitution occurs. Empty or missing variables stop that connection. Daemon environment changes require a process restart. File changes are picked up during reconciliation. Review and trust changes to project file values used in commands, destinations, arguments, child environments or OAuth IDs.

Example config.json with three independent servers

```json
{
  "servers": [
    {"name":"service","transport":"auto","target":"https://${SERVICE_HOST}/mcp","auth":"key","keyEnv":"SERVICE_KEY"},
    {"name":"team","transport":"http","target":"https://example.org/mcp","auth":"oauth","oauthClient":{"id":"${TEAM_ID}","port":43127,"secretEnv":"TEAM_SECRET"}},
    {"name":"local","transport":"stdio","target":"${TOOLS_DIR}/server","args":["--region","${REGION}"],"env":{"TOKEN":"${LOCAL_TOKEN}","REGION":"${REGION}"}}
  ]
}
```

Only referenced values are resolved. Use `keyEnv` or `secretEnv` for credentials and `env` for child variables. Plain literals in config.json are shared with the repository. Avoid secrets in URLs, client IDs, arguments and agent instructions. OAuth sign-in and refresh tokens remain daemon-local. A global definition always uses global sources, even when inherited by a project.
