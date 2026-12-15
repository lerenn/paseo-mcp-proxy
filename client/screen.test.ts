import { expect, it, vi } from "vitest";
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { McpProxyScreen, sharedNames } from "./screen";

const state: unknown[] = [];
let cursor = 0;
const mutate = vi.fn();
const external = vi.hoisted(() => vi.fn());
const update = vi.fn();
const openBrowser = vi.fn();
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
vi.mock("react-native", () => ({ View: "View", Text: "Text", Pressable: "Pressable", TextInput: "TextInput" }));
vi.mock("@getpaseo/plugin/client", () => ({
  openExternalUrl: external,
  useWorkspaces: () => [{ id: "ws", hostId: "desktop" }],
  useHosts: () => [],
  useRpc: () => update,
}));
vi.mock("@getpaseo/plugin/client/ui", () => ({ Icon: "Icon", ScrollView: "ScrollView" }));
vi.mock("@tanstack/react-query", () => ({
  useQuery: () => ({}),
  useMutation: ({ mutationFn }: { mutationFn: typeof run }) => {
    run = mutationFn;
    return { mutate };
  },
}));

it("opens an empty Add MCP form and validates only when saving", () => {
  function render() {
    cursor = 0;
    const screen = McpProxyScreen({ theme: { colors: {} }, layout: {}, host: { id: "local" } } as PluginScreenProps);
    type Node = {
      type: string;
      props: { children?: Node[] | string; onPress?: () => void; onChangeText?: (s: string) => void; value?: string };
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
      (n) => n.props.onPress && JSON.stringify(n.props.children).includes('"' + title + '"'),
    );
    expect(button, title).toBeDefined();
    button!.props.onPress!();
  }
  press("MCPs");
  press("Add MCP");
  const fields = render().filter((n) => n.type === "TextInput");
  expect(fields.map((n) => n.props.value)).toEqual(["", ""]);
  press("Save");
  expect(mutate).not.toHaveBeenCalled();
  fields[0].props.onChangeText!("docs");
  render().filter((n) => n.type === "TextInput")[1].props.onChangeText!("https://example.org/mcp");
  press("Save");
  expect(mutate).toHaveBeenCalledWith(
    expect.objectContaining({
      name: "docs",
      action: "save",
      server: expect.objectContaining({ transport: "auto", auth: "auto" }),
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
  await run({ action: "login", browser: "paseo" });
  expect(openBrowser).toHaveBeenCalledWith({ url, workspaceId: "ws", serverId: "desktop" });
  expect(external).not.toHaveBeenCalled();
  await run({ action: "login", browser: "default" });
  expect(external).toHaveBeenCalledWith(url);
  expect(update).toHaveBeenCalledWith({ action: "login" });
});
