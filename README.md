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
- Workspace settings belong to one Paseo workspace and live with the daemon, under `$PASEO_HOME/plugin-data/lerenn/paseo-mcp-proxy/workspaces/`, never in a repository. Pick a workspace in the place list (top right; search reaches every workspace) to add MCPs to it.

An agent gets global MCPs, its group's MCPs, its project's MCPs and its workspace's MCPs. For one MCP ID, the workspace wins over the project, and the project over global.

### Groups

Groups hold projects and single workspaces; they start as **Work** and **Personal**. A workspace's own group wins over its project's, which helps when many workspaces share one project root. A global MCP with `"groups": ["work"]` reaches only agents in those groups; without `groups` it reaches every agent. Choose this under **Who gets it** in the MCP editor, put a project or workspace in a group from **Groups** or from the **Group** row of its MCPs, and add, rename or remove groups in **Groups**. Groups live in the global config.json:

```json
{
  "groups": [
    { "name": "work", "displayName": "Work", "projects": ["/srv/acme-api"], "workspaces": ["<workspace id>"] },
    { "name": "personal", "displayName": "Personal" }
  ]
}
```

A project or workspace is in one group at most. A group can't be removed while it is the only group of an MCP.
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

A tool call may take 5 minutes. Set `timeoutSeconds` (1 to 540) on an entry to change that for one MCP. When a call reaches the limit, the agent is told which MCP did not answer and after how long; the call may still have gone through on the server. Paseo itself ends a tool call after 10 minutes, and a remote server that sends nothing at all is dropped after 5 minutes whatever the limit.

Servers inherit by name. A project entry replaces the global entry even while awaiting trust. Set `disabled: true` on an entry to pause it. Removing an override restores inheritance unless hidden. Malformed configuration blocks tool injection for the affected scope.

Review each discovered project definition in **MCPs** before trusting it. Approval is bound to the project path and parsed definition. Editing a definition through **Save and trust** grants approval. A changed file definition requires separate approval unless already trusted. Trusting a command allows it to execute with daemon privileges. Approval covers the command and its arguments, not changes to executable contents.

## Authentication

- `auto` is the default for new remote MCPs in the UI. It tries anonymous access or reuses saved OAuth tokens for this definition. After a 401 or 403, choose Sign in or Enter API key according to the challenge. An API key switches the definition to explicit key authentication.
- `none` is the default.
- `key` uses a write-only UI value. The default HTTP header is `Authorization` with a Bearer prefix. Other headers receive the raw value. For stdio, `header` names the environment variable.
- `oauth` uses browser authorization with PKCE and defaults to dynamic client registration. Choose **Sign in** and select the default browser or the Paseo desktop browser. Paseo opens the browser on the selected daemon’s workspace so supported desktop clients route traffic through that daemon. If it has no visible workspace, sign-in opens the selected project or the first registered project for Global. If the browser cannot reach the temporary loopback callback, paste the complete redirect URL into **Callback URL** and choose **Finish sign-in** within ten minutes. Keep that URL private. The SDK refreshes tokens on authentication challenges when a refresh token is available. Sign in again if authorization is revoked. If the provider refuses registration with 401 or 403, sign-in says that it only allows approved apps; use a manual client if you have an app registered with it.

For a pre-registered app, choose **Browser OAuth → Manual client**. Register the displayed callback (default `http://localhost:43127/callback`) and enable PKCE with S256. Enter the client ID and, only for confidential clients, the client secret. Save and sign in. Use a different registered port for simultaneous sign-ins. The definition contains `oauthClient` with `id` and `port`. The secret stays in private daemon storage. Enter it separately on each daemon and after changing the MCP ID, endpoint or client ID. Other edits, such as the port, keep it but need a new sign-in. Leaving it blank preserves an existing secret for the same client and endpoint. Clearing or replacing it requires a new sign-in.

On a headless daemon, the browser usually cannot reach its loopback callback. To let the consent page redirect straight back, put a reverse proxy or tailnet name in front of a fixed port and add `oauthCallback` to the global config.json:

```json
{ "oauthCallback": { "url": "https://dev-box.example.ts.net/mcp-callback", "port": 43128 } }
```

Unless a manual client specifies its own `redirectUri`, each sign-in registers `url` as its redirect URI, and a listener on `host:port` (default host `127.0.0.1`) opens only while a sign-in is pending. Sign-ins share it, so they can run at the same time. The listener answers only the path of `url` and the subpaths of pending sign-ins (404 for anything else); if the proxy strips its prefix, set `path` to what the listener receives, such as `"/"`. The `state` check still applies. Set `host` only to bind another interface, such as a tailnet address. Manual clients use this URL instead of their port, so register it with the provider. Project files accept but ignore the field. The paste fallback keeps working.

A manual client can also set, in config.json, `scopes` (sent as `scope` on the authorization request, in place of the scopes the server advertises) and `authorizeParams` (extra authorization query parameters, for providers that want a workspace hint or user scopes under their own parameter name). Sign-in sets `client_id`, `redirect_uri`, `state`, `response_type`, `scope`, `resource` and `code_challenge*` itself, so `authorizeParams` can't. Changing either requires a new sign-in. The screen keeps both when you edit the MCP.

If the app registered a different redirect URI, set `redirectUri` to it instead of `port`. It is sent verbatim. A redirect URI at the shared `oauthCallback` address or under its path (for example `https://dev-box.example.ts.net/mcp-callback/acme`) uses the shared listener. Otherwise, a plain `http` loopback URI (`127.0.0.1`, `localhost` or `[::1]`) also sets the host, port and path the callback listener uses, for example `"redirectUri": "http://127.0.0.1:8090/oauth/callback"`. For any other URI, or when the browser can't reach the daemon, paste the complete redirect URL into **Callback URL** as usual; it must match this URI.

```json
"oauthClient": {
  "id": "acme-client",
  "port": 43127,
  "scopes": ["docs:read", "docs:write"],
  "authorizeParams": { "team": "T000EXAMPLE", "user_scope": "docs:read,search:read" }
}
```

Keys, OAuth data and approvals are stored in `$PASEO_HOME/plugin-data/lerenn/paseo-mcp-proxy/private.json` with mode 0600. This file is unencrypted. The proxy refuses to read it, or a .env file, through a symlink, when it belongs to another user, or when other users can read or change it. Keep secrets out of configuration URLs and arguments. Use HTTPS for remote servers.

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

The endpoint offers the effective global MCPs with the same names, trust, `disabled` and `disabledTools` rules and rechecks as session tools, and each MCP's instructions as server instructions. Each listed MCP tool carries `_meta` with `paseo-mcp-proxy/server` (the MCP ID) and `paseo-mcp-proxy/tool` (the upstream tool name), so clients can group tools without parsing names; `mcp_search` and `mcp_call` have none. Results pass through as the MCP returned them (content, structured content, error flag). Calls appear in the activity log with `via endpoint`. Each request reads the current tool list, so clients see changes on their next list. Removing `endpoint` closes the server; changing the port or key file restarts it. A busy port is retried every three seconds; the activity log notes it once and again when the endpoint is back. The endpoint follows `toolMode` unless `endpoint.tools` sets `"all"` or `"search"`; use `"all"` for clients that find tools by name or schema. Project configuration files ignore `endpoint`.

The endpoint serves the global MCPs that are for everyone. To also serve the global MCPs of some groups, list them by name or ID: `"endpoint": { "port": 43200, "groups": ["Work"] }`. Project and workspace MCPs are never served.

Run `npm run typecheck` and `npm test` locally. Tests use loopback servers and a child process.

## Agent tools

Set `"agentTools": true` in the global config.json to let agents manage MCPs from chat. It is off by default. Each new interactive session then gets six tools:

- `mcp_proxy_list` lists the MCPs that reach this workspace, with scope (global, group, project or workspace), whether this agent uses it, status, tool count and definition, plus the groups and this workspace's group.
- `mcp_proxy_save` adds an MCP or replaces the one with the same ID in the same scope. `scope` is `global` (default), `group` (with `groups`, default this workspace's group), `project` or `workspace`. It takes the same definition as config.json, plus an optional `key` or `clientSecret`. A project or workspace MCP stays off until you press **Trust** on the card the agent puts in its chat; the card shows what it reaches or runs, and trusts only that exact definition.
- `mcp_proxy_change` connects, disconnects, enables, disables or removes an MCP, or cancels a sign-in that is waiting. It acts on the definition the agent uses unless `scope` names another.
- `mcp_proxy_join_group` asks to put this workspace (or its project) in a group. Nothing changes until you press the button on the card it puts in the chat.
- `mcp_proxy_sign_in` starts a browser sign-in and, when the turn ends, puts a card in the agent's chat. The card has a button that opens the sign-in page, and shows **Connected** with the tool count when sign-in completes. **Cancel** stops a waiting sign-in. A shared callback listener stays open until the last sign-in ends. If the link expires, **New link** starts again; after a cancel, **Sign in again** does.
- `mcp_proxy_finish_sign_in` finishes a sign-in with the callback URL from the browser, when the browser cannot reach the daemon.

While a sign-in an agent started is waiting, MCP Proxy also offers it to an attention plugin, if one is installed that serves `follow.attention-set`: one item per MCP, naming the agent that asked last. Its button opens a fresh sign-in link on every press (`mcp-proxy.sign-in-link`), takes the pasted callback address when the redirect is loopback, and removing the item cancels the sign-in (`mcp-proxy.cancel-sign-in`). The item holds only the MCP ID and plain words, and clears once the MCP is connected. Without such a plugin nothing changes.

Agents change MCPs through the same checks as the MCP Proxy screen, and each change appears in **Activity** with the agent's name. Agents can add local commands to the global config, which run with daemon privileges, so enable this only for agents you trust with the daemon. Agents cannot trust project or workspace definitions, and cannot change groups. Background agents and providers without attached tools get no agent tools.

## Environment variables

In **Add MCP** or **Edit**, choose **API key → Environment variable** or **Browser OAuth → Manual client → Environment variable**. Enter a variable name such as `SERVICE_KEY`. To supply a client ID from the environment, enter `${SERVICE_CLIENT_ID}` in **Client ID**.

Each daemon looks up variables in this order, stopping at the first definition.

1. The daemon process environment (including Kubernetes Secret variables).
2. For a project MCP, `<project root>/.paseo/plugins/mcp-proxy/.env`.
3. `$PASEO_HOME/plugins/lerenn/mcp-proxy/.env`, normally `~/.paseo/plugins/lerenn/mcp-proxy/.env`.

Use plain `NAME=value` lines. Keep files private (mode 0600, or the proxy refuses them) and exclude them from Git before adding credentials. These are regular files beside the plugin configs. The workspace root .env is not read. No shell evaluation or recursive substitution occurs. Empty or missing variables stop that connection. Daemon environment changes require a process restart. File changes are picked up during reconciliation. Review and trust changes to project file values used in commands, destinations, arguments, child environments or OAuth IDs.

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

## Agent tool compatibility

The proxy skips background agents, history opens and sessions where Paseo disables tools. When the host supplies `capabilities.disabledTools`, it excludes those names from direct tools, search results and calls through `mcp_call`. Older hosts can omit capabilities.

Paseo plugin SDK 0.17.0 supports text, structured data and an error flag in `AgentToolResult`. Agents receive MCP content blocks (including images and resources) as JSON text alongside any upstream structured data. Native images and resources need SDK and host support. The MCP endpoint already forwards the original content blocks.
