import { expect, it, vi } from "vitest";
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { McpProxyScreen, sharedNames } from "./screen";
import { GroupsTab } from "./groups";

const state: unknown[] = [];
let cursor = 0;
const mutate = vi.fn();
const external = vi.hoisted(() => vi.fn());
const extra = vi.hoisted(() => [] as unknown[]);
const update = vi.fn();
const openBrowser = vi.fn();
const openWorkspace = vi.fn().mockResolvedValue({ id: "lab-workspace" });
const clients = vi.fn((_id: string) => ({ workspaces: { open: openWorkspace } }));
let run: (input: unknown) => Promise<void>;

vi.mock("react", () => ({
  useState(initial: unknown) {
    const i = cursor++;
    if (i >= state.length) state.push(initial);
    return [
      state[i],
      (next: unknown) => {
        state[i] = next;
      },
    ];
  },
}));
vi.mock("react-native", () => ({
  Platform: { OS: "web" },
  View: "View",
  Text: "Text",
  Pressable: "Pressable",
  TextInput: "TextInput",
}));
vi.mock("@getpaseo/plugin/client", () => ({
  openExternalUrl: external,
  getPaseoClient: (id: string) => clients(id),
  // Honors the host filter, and answers grouped queries with one group per workspace.
  useWorkspaces: (q?: { hosts?: string[]; groupBy?: unknown }) => {
    if (q?.hosts && !q.hosts.includes("desktop")) return [];
    return q?.groupBy
      ? [{ key: "ws\n/lab/project", title: "Lab", items: [{ id: "ws", hostId: "desktop" }] }]
      : [{ id: "ws", hostId: "desktop" }];
  },
  useHosts: () => [],
  useRpc: () => update,
}));
vi.mock("@getpaseo/plugin/client/ui", () => ({ Icon: "Icon", ScrollView: "ScrollView" }));
vi.mock("@tanstack/react-query", () => ({
  useQuery: () => ({
    data: {
      projects: ["/lab/project"],
      rows: [
        {
          id: "demo",
          scope: "",
          trusted: true,
          status: "Connected",
          tools: [{}, {}],
          server: { name: "demo", transport: "auto", target: "https://demo.test", auth: "auto" },
        },
        {
          id: "z",
          scope: "/lab/project",
          trusted: true,
          status: "Sign in required",
          tools: Array(10).fill({}),
          server: { name: "z", displayName: "Alpha", transport: "auto", target: "https://alpha.test", auth: "auto" },
        },
        ...extra,
      ],
      disabled: [],
      errors: [],
      activity: [],
      groups: [
        { name: "work", displayName: "Work", projects: ["/lab/project"], workspaces: [] },
        { name: "personal", displayName: "Personal", projects: [], workspaces: [] },
      ],
      workspaces: {},
    },
  }),
  useMutation: ({ mutationFn }: { mutationFn: typeof run }) => {
    run = mutationFn;
    return { mutate };
  },
}));

function render() {
  cursor = 0;
  const screen = McpProxyScreen({ theme: { colors: {} }, layout: {}, host: { id: "local" } } as PluginScreenProps);
  type Node = {
    type: string;
    props: {
      accessibilityLabel?: string;
      accessibilityState?: { selected: boolean };
      children?: Node[] | string;
      onPress?: () => void;
      onChangeText?: (s: string) => void;
      value?: string;
      secureTextEntry?: boolean;
    };
  };
  const nodes: Node[] = [];
  function visit(node: Node | Node[] | string | undefined) {
    if (Array.isArray(node)) node.forEach(visit);
    else if (node && typeof node === "object") {
      nodes.push(node);
      visit(node.props.children);
    }
  }
  visit(screen as unknown as Node);
  return nodes;
}
function press(title: string) {
  const button = render().find(
    (n) =>
      n.props.onPress &&
      (n.props.accessibilityLabel === title || JSON.stringify(n.props.children).includes('"' + title + '"')),
  );
  expect(button, title).toBeDefined();
  button!.props.onPress!();
}
it("sorts Overview by display name, scope, status and numeric tool count", () => {
  state.length = 0;
  const first = () => render().find((n) => n.props.accessibilityLabel?.startsWith("Manage "))?.props.accessibilityLabel;
  expect(first()).toContain("Alpha");
  press("Sort by MCP");
  expect(first()).toContain("demo");
  press("Sort by Tools");
  expect(first()).toContain("Alpha");
  press("Sort by Tools");
  expect(first()).toContain("demo");
  press("Sort by Scope");
  expect(first()).toContain("demo");
  press("Sort by Status");
  expect(first()).toContain("demo");
});
it("prefills MCP search from Overview and supports clearing and filtering by ID", () => {
  state.length = 0;
  press("Manage Alpha in /lab/project");
  const search = () => render().find((n) => n.props.accessibilityLabel === "Search MCPs")!;
  const visible = () =>
    render()
      .filter((n) => n.type === "Text")
      .map((n) => n.props.children);
  expect(search().props.value).toBe("Alpha");
  expect(visible()).toContain("Alpha");
  expect(visible()).not.toContain("demo");
  press("Compact view");
  search().props.onChangeText!(" Z ");
  expect(visible()).toContain("Alpha");
  expect(visible()).not.toContain("demo");
  search().props.onChangeText!("missing");
  expect(visible()).toContain("No matching MCPs.");
  press("Clear search");
  expect(visible()).toEqual(expect.arrayContaining(["Alpha", "demo"]));
  press("Overview");
  press("Manage demo in Global");
  expect(search().props.value).toBe("demo");
});
it("sorts normal and compact MCP cards by the displayed fields", () => {
  state.length = 0;
  press("MCPs");
  const first = () =>
    render().find((n) => n.type === "Text" && ["demo", "Alpha"].includes(String(n.props.children)))?.props.children;
  expect(first()).toBe("Alpha");
  press("Sort by Name");
  expect(first()).toBe("demo");
  press("Compact view");
  expect(first()).toBe("demo");
  press("Sort by Tools");
  expect(first()).toBe("Alpha");
  press("Sort by Scope");
  expect(first()).toBe("demo");
  press("Sort by Status");
  press("Sort by Status");
  expect(first()).toBe("Alpha");
});
it("opens an empty Add MCP form and validates only when saving", () => {
  state.length = 0;
  press("MCPs");
  const visible = () =>
    render()
      .filter((n) => n.type === "Text")
      .map((n) => n.props.children);
  expect(visible()).toContain("https://demo.test · auto · 2 tools");
  const selectedView = () =>
    render().find((n) => n.props.accessibilityLabel?.endsWith(" view") && n.props.accessibilityState?.selected)?.props
      .accessibilityLabel;
  expect(selectedView()).toBe("Normal view");
  press("Compact view");
  expect(selectedView()).toBe("Compact view");
  expect(visible()).toEqual(expect.arrayContaining(["demo", "Connected", "2 tools · Global", "Reconnect", "Edit"]));
  expect(visible()).not.toContain("https://demo.test · auto · 2 tools");
  press("Normal view");
  expect(visible()).toContain("https://demo.test · auto · 2 tools");
  press("Add MCP");
  const fields = render().filter((n) => n.type === "TextInput");
  expect(fields.map((n) => n.props.value)).toEqual(["", "", ""]);
  press("Save");
  expect(mutate).not.toHaveBeenCalled();
  fields[0].props.onChangeText!("Annie for Anyshift-Infrastructure (Dev)");
  render().filter((n) => n.type === "TextInput")[1].props.onChangeText!("https://example.org/mcp");
  render().filter((n) => n.type === "TextInput")[2].props.onChangeText!("Use for development only.");
  press("Save");
  expect(mutate).toHaveBeenCalledWith(
    expect.objectContaining({
      name: "annie-for-anyshift-infrastructure-dev",
      action: "save",
      server: expect.objectContaining({
        instructions: "Use for development only.",
        displayName: "Annie for Anyshift-Infrastructure (Dev)",
        transport: "auto",
        auth: "auto",
      }),
    }),
  );
});

it("shares only unambiguous custom names across matching Git projects", () => {
  const keys = { "/lab/workspace": "remote:org/workspace" };
  const peer = { projectKey: "remote:org/workspace", projectCustomName: "Anyshift" };
  expect(sharedNames(keys, [peer, { projectKey: "remote:other/workspace", projectCustomName: "Other" }])).toEqual({
    "/lab/workspace": "Anyshift",
  });
  expect(sharedNames(keys, [peer, { ...peer, projectCustomName: "Different" }])).toEqual({});
  expect(sharedNames({}, [peer])).toEqual({});
});

it("opens the chosen browser without sending the preference to the daemon", async () => {
  cursor = 0;
  McpProxyScreen({
    theme: { colors: {} },
    layout: {},
    host: { id: "lab" },
    navigation: { openBrowser },
  } as unknown as PluginScreenProps);
  const url = "https://example.org/auth";
  update.mockResolvedValue({ url });
  openBrowser.mockImplementationOnce(() => {
    throw Error("Workspace is unavailable on the requested host.");
  });
  await run({ action: "login", browser: "paseo" });
  expect(clients).toHaveBeenCalledWith("lab");
  expect(openWorkspace).toHaveBeenCalledWith("/lab/project");
  expect(update).toHaveBeenCalledTimes(1);
  expect(openBrowser).toHaveBeenCalledWith({ url, workspaceId: "lab-workspace", serverId: "lab" });
  expect(external).not.toHaveBeenCalled();
  await run({ action: "login", browser: "default" });
  expect(external).toHaveBeenCalledWith(url);
  expect(update).toHaveBeenCalledWith({ action: "login" });
});

it("keeps the OAuth secret out of the server definition", () => {
  state.length = 0;
  press("MCPs");
  press("Add MCP");
  press("Browser OAuth");
  press("Manual client");
  const input = (label: string, value: string) =>
    render().find((n) => n.type === "TextInput" && n.props.accessibilityLabel?.startsWith(label))!.props.onChangeText!(
      value,
    );
  input("Display name", "Example");
  input("MCP URL", "https://example.org/mcp");
  input("Client ID", "test-id");
  input("Client secret", "test-secret");
  press("Save");
  const payload = mutate.mock.lastCall![0];
  expect(payload.clientSecret).toBe("test-secret");
  expect(payload.server.oauthClient).toEqual({ id: "test-id", port: 43127 });
  expect(JSON.stringify(payload.server)).not.toContain("test-secret");
});
it("saves variable references instead of typed credentials", () => {
  state.length = 0;
  press("MCPs");
  press("Add MCP");
  const input = (name: string, value: string) =>
    render().find((n) => n.type === "TextInput" && n.props.accessibilityLabel?.startsWith(name))!.props.onChangeText!(
      value,
    );
  input("Display name", "Service");
  input("MCP URL", "${SERVICE_URL}");
  press("API key");
  input("API key", "discard-me");
  press("Environment variable");
  input("API key variable name", "SERVICE_KEY");
  press("Save");
  expect(mutate.mock.lastCall![0].server.keyEnv).toBe("SERVICE_KEY");
  expect(mutate.mock.lastCall![0].key).toBeUndefined();
  press("Browser OAuth");
  press("Manual client");
  input("Client ID", "${CLIENT_ID}");
  press("Environment variable");
  input("Client secret variable name", "SERVICE_SECRET");
  press("Save");
  const payload = mutate.mock.lastCall![0];
  expect(payload.server.oauthClient).toEqual({ id: "${CLIENT_ID}", port: 43127, secretEnv: "SERVICE_SECRET" });
  expect(payload.clientSecret).toBeUndefined();
  expect(payload.server.keyEnv).toBeUndefined();
});

it("disconnects a connected MCP from its card", () => {
  state.length = 0;
  press("MCPs");
  press("Disconnect");
  expect(mutate).toHaveBeenLastCalledWith({ scope: "", name: "demo", action: "disconnect", id: "demo" });
});

it("shows the pasted callback address so a wrong paste can be seen", () => {
  extra.push({
    id: "docs",
    scope: "",
    trusted: true,
    status: "Signing in",
    tools: [],
    server: { name: "example-docs", transport: "auto", target: "https://acme.example/mcp", auth: "oauth" },
  });
  try {
    press("MCPs");
    const field = () => render().find((n) => n.props.accessibilityLabel === "Callback URL")!;
    expect(field().props.secureTextEntry).toBeFalsy();
    field().props.onChangeText!("127.0.0.1:43210/callback?code=c&state=s");
    expect(field().props.value).toBe("127.0.0.1:43210/callback?code=c&state=s");
    mutate.mockClear();
    press("Finish sign-in");
    expect(mutate).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "finishLogin",
        id: "docs",
        callback: "127.0.0.1:43210/callback?code=c&state=s",
      }),
    );
  } finally {
    extra.length = 0;
  }
});

it("limits a global MCP to groups from the editor, or gives it to every agent", () => {
  state.length = 0;
  mutate.mockClear();
  press("MCPs");
  press("Add MCP");
  const input = (name: string, value: string) =>
    render().find((n) => n.type === "TextInput" && n.props.accessibilityLabel?.startsWith(name))!.props.onChangeText!(
      value,
    );
  input("Display name", "Tickets");
  input("MCP URL", "https://example.org/mcp");
  press("Work");
  press("Save");
  expect(mutate.mock.lastCall![0]).toMatchObject({ scope: "", server: { name: "tickets", groups: ["work"] } });
  press("Every agent");
  press("Save");
  expect(mutate.mock.lastCall![0].server.groups).toBeUndefined();
});

it("moves the selected project between groups from its MCPs", () => {
  state.length = 0;
  mutate.mockClear();
  press("Manage Alpha in /lab/project");
  const selected = () =>
    render().find((n) => n.props.accessibilityLabel?.startsWith("Group: ") && n.props.accessibilityState?.selected)
      ?.props.accessibilityLabel;
  expect(selected()).toBe("Group: Work");
  press("Group: Personal");
  expect(mutate).toHaveBeenLastCalledWith({
    action: "setGroup",
    scope: "/lab/project",
    name: "personal",
    group: "personal",
  });
  press("Group: None");
  expect(mutate).toHaveBeenLastCalledWith({ action: "setGroup", scope: "/lab/project", name: "work", group: null });
});

it("shows each group's places and MCPs, and adds or takes out places", () => {
  state.length = 0;
  cursor = 0;
  const act = vi.fn();
  const open = vi.fn();
  const data = {
    groups: [{ name: "work", displayName: "Work", projects: ["/lab/project"], workspaces: ["ws-1"] }],
    rows: [
      { id: "t", scope: "", server: { name: "tickets", displayName: "Tickets", groups: ["work"] } },
      { id: "b", scope: "", server: { name: "browser" } },
    ],
  };
  const places = [
    { scope: "/lab/project", name: "Lab", detail: "Project" },
    { scope: "workspace:ws-1", name: "Site", detail: "Workspace in Lab" },
    { scope: "workspace:ws-2", name: "Notes", detail: "Workspace in Lab" },
  ];
  type Node = { type: string; props: { accessibilityLabel?: string; children?: unknown; onPress?: () => void } };
  const nodes = () => {
    cursor = 0;
    const out: Node[] = [];
    const visit = (n: unknown) => {
      if (Array.isArray(n)) n.forEach(visit);
      else if (n && typeof n === "object" && "props" in n) {
        out.push(n as Node);
        visit((n as Node).props.children);
      }
    };
    visit(
      GroupsTab({
        theme: { colors: {} } as never,
        data: data as never,
        places,
        label: (scope) => places.find((p) => p.scope === scope)?.name ?? scope,
        busy: false,
        act,
        open,
      }),
    );
    return out;
  };
  const tap = (label: string) => nodes().find((n) => n.props.accessibilityLabel === label)!.props.onPress!();
  const texts = () => nodes().flatMap((n) => (typeof n.props.children === "string" ? [n.props.children] : []));
  expect(texts()).toEqual(expect.arrayContaining(["Lab", "Site", "Tickets", "And every global MCP: browser."]));
  tap("Take Site out of the group");
  expect(act).toHaveBeenLastCalledWith({ action: "setGroup", scope: "workspace:ws-1", name: "work", group: null });
  tap("Open Lab MCPs");
  expect(open).toHaveBeenCalledWith("/lab/project");
  tap("Add a project or workspace to Work");
  tap("Put Notes in Work");
  expect(act).toHaveBeenLastCalledWith({ action: "setGroup", scope: "workspace:ws-2", name: "work", group: "work" });
});
