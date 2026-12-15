import { expect, it, vi } from "vitest";
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { McpProxyScreen, sharedNames } from "./screen";

const state: unknown[] = [];
let cursor = 0;
const mutate = vi.fn();
const external = vi.hoisted(() => vi.fn());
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
  useWorkspaces: () => [{ id: "ws", hostId: "desktop" }],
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
      ],
      disabled: [],
      errors: [],
      activity: [],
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
