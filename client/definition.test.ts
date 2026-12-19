import { expect, it, vi } from "vitest";
import { definition } from "../shared/contracts";

vi.mock("@getpaseo/plugin/client/ui", () => ({ Icon: () => null }));
vi.mock("react-native", () => ({ Pressable: "Pressable", Text: "Text", View: "View" }));
const { facts, variables } = await import("./definition");

it("describes a remote MCP by address, host, sign-in and the daemon variables it reads", () => {
  const d = definition.parse({
    name: "tracker",
    transport: "http",
    target: "https://mcp.example.org/${TEAM}/mcp",
    auth: "key",
    keyEnv: "TRACKER_KEY",
  });
  expect(variables(d)).toEqual(["TEAM", "TRACKER_KEY"]);
  expect(facts(d)).toEqual([
    { label: "Address", value: "https://mcp.example.org/${TEAM}/mcp", mono: true },
    { label: "Reaches", value: "mcp.example.org" },
    { label: "Sign-in", value: "API key from TRACKER_KEY" },
    { label: "Reads", value: "TEAM, TRACKER_KEY", mono: true },
  ]);
});

it("says a command runs on this computer and which variables it passes", () => {
  const d = definition.parse({
    name: "files",
    transport: "stdio",
    target: "npx",
    args: ["-y", "files-mcp"],
    env: { FILES_TOKEN: "${ALICE_TOKEN}" },
  });
  expect(facts(d)).toEqual([
    { label: "Runs", value: "npx -y files-mcp", mono: true },
    { label: "Reaches", value: "This computer, with Paseo's access" },
    { label: "Sign-in", value: "None" },
    { label: "Reads", value: "ALICE_TOKEN", mono: true },
    { label: "Passes", value: "FILES_TOKEN", mono: true },
  ]);
});
