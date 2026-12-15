import {
  useHosts,
  useWorkspaces,
  getPaseoClient,
  useRpc,
  openExternalUrl,
  type PluginScreenProps,
  type PluginSidebarItemProps,
} from "@getpaseo/plugin/client";
import { Icon, ScrollView, SidebarRow } from "@getpaseo/plugin/client/ui";
import { useQuery, useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import { mcpIcon } from "./icons";
import { change, read, definition, type Definition, type Row } from "../shared/contracts";

export const SCREEN_ID = "mcp-proxy";
const TABS = [
  { id: "overview", label: "Overview", icon: "Gauge" },
  { id: "servers", label: "MCPs", icon: "Server" },
  { id: "activity", label: "Activity", icon: "Activity" },
] as const;
type TabId = (typeof TABS)[number]["id"];
export function McpProxySidebarItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon={{ svg: mcpIcon }}
      label="MCP Proxy"
      active={currentScreen?.screenId === SCREEN_ID}
      onPress={() => openScreen({ screenId: SCREEN_ID })}
    />
  );
}

export function McpProxyScreen({ theme, layout, host, navigation }: PluginScreenProps) {
  const [tab, setTab] = useState<TabId>("overview");
  const [titleHeight, setTitleHeight] = useState(34);
  const [projectsOpen, setProjectsOpen] = useState(false);
  const [scope, setScope] = useState("");
  const [edit, setEdit] = useState<{ row?: Row; d: Definition }>();
  const [args, setArgs] = useState("");
  const [key, setKey] = useState("");
  const [error, setError] = useState("");
  const [browserMenu, setBrowserMenu] = useState("");
  const [callback, setCallback] = useState({ id: "", value: "" });
  const workspaces = useWorkspaces({ where: (w) => !w.background });
  const matching = useWorkspaces({ hosts: [host.id], where: (w) => !w.background && w.projectRootPath === scope });
  const workspace = matching[0] ?? workspaces.find((w) => w.hostId === host.id) ?? workspaces[0];
  const [more, setMore] = useState("");
  const [confirm, setConfirm] = useState("");
  const get = useRpc(read),
    update = useRpc(change);
  const overview = tab === "overview";
  const filter = { scope: overview ? "" : scope, overview };
  const query = useQuery({
    queryKey: ["mcp-proxy", host.id, filter],
    queryFn: () => get(filter),
    refetchInterval: 3000,
  });
  const mutation = useMutation({
    mutationFn: async ({ browser, ...input }: Parameters<typeof update>[0] & { browser?: "default" | "paseo" }) => {
      const response = await update(input);
      if (!response.url) return;
      if (browser === "paseo") {
        if (!navigation?.openBrowser || !workspace) throw Error("Paseo browser requires a desktop workspace.");
        navigation.openBrowser({ url: response.url, workspaceId: workspace.id, serverId: workspace.hostId });
      } else await openExternalUrl(response.url);
    },
    onSuccess: () => {
      reset();
      void query.refetch();
    },
    onError: (e) => setError(e.message),
  });
  function reset() {
    setBrowserMenu("");
    setCallback({ id: "", value: "" });
    setMore("");
    setProjectsOpen(false);
    setEdit(undefined);
    setKey("");
    setError("");
    setConfirm("");
  }
  const data = query.data;
  const peers = useHosts()
    .filter((h) => h.status === "online" && h.serverId !== host.id)
    .map((h) => h.serverId);
  const keys = data?.unnamedKeys ?? {};
  const aliases = useQuery({
    queryKey: ["mcp-proxy-names", host.id, peers, keys],
    enabled: peers.length > 0 && Object.keys(keys).length > 0,
    refetchInterval: 30000,
    queryFn: async () => {
      const lists = await Promise.all(
        peers.map(async (id) => {
          try {
            return (await getPaseoClient(id).projects.list()).projects;
          } catch {
            return [];
          }
        }),
      );
      return sharedNames(keys, lists.flat());
    },
  });
  const rows = data?.rows ?? [];
  const hidden = (r: Row) =>
    !r.scope &&
    !!scope &&
    (data?.disabled.includes(r.server.name) || rows.some((p) => p.scope && p.server.name === r.server.name));
  const c = theme.colors;
  const pad = layout.compact ? 16 : 28;
  const card = { borderWidth: 1, borderColor: c.border, borderRadius: 12, padding: 16, gap: 12 };
  const line = { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 } as const;
  const tableRow = {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 16,
    paddingVertical: 14,
    gap: 12,
  } as const;
  const scopeLabel = (value: string) =>
    aliases.data?.[value] ||
    data?.projectNames?.[value] ||
    (value ? value.split(/[\\/]/).filter(Boolean).slice(-2).join("/") : "Global");
  const label = (title: string, strong = false) => (
    <Text
      selectable
      style={{
        color: strong ? c.foreground : c.foregroundMuted,
        fontSize: strong ? 16 : 13,
        fontWeight: strong ? "600" : "400",
      }}
    >
      {title}
    </Text>
  );
  const button = (title: string, fn: () => void, active = false, danger = false) => (
    <Pressable
      accessibilityRole="button"
      disabled={mutation.isPending}
      onPress={fn}
      style={{
        alignItems: "center",
        paddingVertical: 9,
        paddingHorizontal: 13,
        borderWidth: 1,
        borderRadius: 8,
        borderColor: active ? c.accent : c.border,
        backgroundColor: active ? c.accent : c.surface0,
      }}
    >
      <Text style={{ color: active ? "white" : danger ? c.statusDanger : c.foreground, fontWeight: "600" }}>
        {title}
      </Text>
    </Pressable>
  );
  const field = (title: string, value: string, onChangeText: (v: string) => void, secret = false) => (
    <View style={{ gap: 6 }}>
      {label(title)}
      <TextInput
        accessibilityLabel={title}
        autoCapitalize="none"
        autoCorrect={false}
        secureTextEntry={secret}
        value={value}
        onChangeText={onChangeText}
        style={{ borderRadius: 8, borderWidth: 1, borderColor: c.border, color: c.foreground, padding: 10 }}
      />
    </View>
  );
  function editor(row?: Row) {
    reset();
    const d: Definition = row?.server ?? {
      name: "",
      target: "",
      transport: "auto",
      args: [],
      auth: "auto",
      header: "Authorization",
      disabledTools: [],
      disabled: false,
    };
    setArgs(JSON.stringify(d.args));
    setEdit({ row, d });
    setTab("servers");
  }
  const d = edit?.d;
  function patch(values: Partial<Definition>) {
    if (edit) setEdit({ ...edit, d: { ...edit.d, ...values } });
  }
  function save() {
    if (!d) return;
    if (
      d.auth === "key" &&
      !key &&
      (!edit?.row?.id ||
        edit.row.status === "Key required" ||
        edit.row.status === "API key required" ||
        edit.row.status === "Authentication required" ||
        edit.row.status === "Sign in required")
    )
      return setError("Enter an API key.");
    let parsed;
    try {
      parsed = definition.safeParse({ ...d, args: d.transport === "stdio" ? JSON.parse(args) : [] });
    } catch {
      return setError("Enter arguments as a JSON array of strings.");
    }
    if (!parsed.success) return setError(parsed.error.issues[0].message);
    mutation.mutate({ scope, action: "save", name: d.name, id: edit?.row?.id || undefined, server: parsed.data, key });
  }
  function serverCard(r: Row) {
    const s = r.server;
    const local = r.scope === scope;
    const action = (action: "trust" | "connect" | "login" | "remove" | "hide" | "restore") =>
      mutation.mutate({ scope, action, id: r.id, name: s.name });
    const menu = browserMenu === r.id;
    const login = (browser: "default" | "paseo") => {
      setBrowserMenu("");
      mutation.mutate({ scope, action: "login", id: r.id, name: s.name, browser });
    };
    const toggle = (server: Definition) => mutation.mutate({ action: "save", scope, name: s.name, id: r.id, server });
    const override = rows.some((p) => p.scope && p.server.name === s.name);
    return (
      <View style={[card, menu && { zIndex: 10 }]} key={r.id}>
        <View style={line}>
          {label(s.name, true)}
          {label(s.transport.toUpperCase() + " · " + (local ? (scope ? "Project" : "Global") : "Inherited"))}
          <Text
            style={{
              color: hidden(r) ? c.foregroundMuted : r.status === "Connected" ? c.statusSuccess : c.statusWarning,
            }}
          >
            {hidden(r) ? (override ? "Overridden" : "Hidden") : r.status}
          </Text>
        </View>
        {label(s.target + " · " + s.auth + " · " + r.tools.length + " tools")}
        {!r.trusted && (
          <>
            {label(JSON.stringify(s, null, 2))}
            {label(
              "Trust allows this definition to run on the Paseo daemon. Review the destination, command and arguments.",
            )}
            {button("Trust this definition", () => action("trust"), true)}
          </>
        )}
        {tab === "servers" && local && r.trusted && (
          <>
            <View style={{ ...line, justifyContent: "space-between" }}>
              <View style={line}>
                {s.disabled ? (
                  button("Enable", () => toggle({ ...s, disabled: false }), true)
                ) : (
                  <>
                    {(s.auth === "oauth" ||
                      (s.auth === "auto" && ["Sign in required", "Authentication required"].includes(r.status))) && (
                      <View style={{ zIndex: 5 }}>
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel="Sign in"
                          accessibilityState={{ expanded: menu }}
                          disabled={mutation.isPending}
                          onPress={() => setBrowserMenu(menu ? "" : r.id)}
                          style={{
                            ...line,
                            backgroundColor: c.accent,
                            borderRadius: 8,
                            paddingVertical: 10,
                            paddingHorizontal: 14,
                          }}
                        >
                          <Text style={{ color: c.accentForeground, fontWeight: "600" }}>Sign in</Text>
                          <Icon name={menu ? "ChevronUp" : "ChevronDown"} size={15} color={c.accentForeground} />
                        </Pressable>
                        {menu && (
                          <View
                            style={{
                              position: "absolute",
                              top: "100%",
                              left: 0,
                              marginTop: 5,
                              width: 232,
                              borderRadius: 10,
                              borderWidth: 1,
                              borderColor: c.border,
                              backgroundColor: c.surface0,
                              padding: 5,
                              elevation: 6,
                            }}
                          >
                            {(["default", "paseo"] as const).map((browser) => {
                              const unavailable = browser === "paseo" && (!navigation?.openBrowser || !workspace);
                              return (
                                <Pressable
                                  key={browser}
                                  accessibilityRole="button"
                                  disabled={unavailable}
                                  onPress={() => login(browser)}
                                  style={({ pressed }) => ({
                                    ...line,
                                    padding: 11,
                                    borderRadius: 6,
                                    backgroundColor: pressed ? c.border : "transparent",
                                  })}
                                >
                                  <Icon
                                    name={browser === "default" ? "ExternalLink" : "Globe"}
                                    color={c.foregroundMuted}
                                    size={16}
                                  />
                                  <Text style={{ color: unavailable ? c.foregroundMuted : c.foreground }}>
                                    {browser === "default" ? "Default web browser" : "Paseo web browser"}
                                  </Text>
                                </Pressable>
                              );
                            })}
                            {(!navigation?.openBrowser || !workspace) && label("Paseo requires a desktop workspace.")}
                          </View>
                        )}
                      </View>
                    )}
                    {((s.auth === "auto" &&
                      ["API key required", "Authentication required", "Sign in required"].includes(r.status)) ||
                      (s.auth === "key" && r.status === "Key required")) &&
                      button(
                        "Enter API key",
                        () => editor({ ...r, server: { ...s, auth: "key" } }),
                        ["Key required", "API key required"].includes(r.status),
                      )}
                    {button("Reconnect", () => action("connect"))}
                  </>
                )}
              </View>
              <View style={line}>
                {button("Edit", () => editor(r))}
                {button(more === r.id ? "Less ▴" : "More ▾", () => {
                  setConfirm("");
                  setMore(more === r.id ? "" : r.id);
                })}
              </View>
            </View>
            {r.status === "Signing in" && (
              <>
                {label(
                  "If the browser cannot reach the daemon, paste the full callback URL from its address bar here within five minutes.",
                )}
                {field(
                  "Callback URL",
                  callback.id === r.id ? callback.value : "",
                  (value) => setCallback({ id: r.id, value }),
                  true,
                )}
                {button("Finish sign-in", () =>
                  mutation.mutate({
                    scope,
                    id: r.id,
                    name: s.name,
                    action: "finishLogin",
                    callback: callback.id === r.id ? callback.value : "",
                  }),
                )}
              </>
            )}
            {more === r.id && (
              <View style={{ ...line, justifyContent: "flex-end" }}>
                {confirm === r.id
                  ? button("Cancel", () => setConfirm(""))
                  : !s.disabled && button("Disable", () => toggle({ ...s, disabled: true }))}
                {button(
                  confirm === r.id ? "Confirm removal" : "Remove",
                  () => (confirm === r.id ? action("remove") : setConfirm(r.id)),
                  false,
                  true,
                )}
              </View>
            )}
          </>
        )}
        {tab === "servers" && !local && !override && (
          <View style={line}>
            {button(hidden(r) ? "Restore" : "Hide for project", () => action(hidden(r) ? "restore" : "hide"))}
            {button("Override", () => editor({ ...r, id: "", scope }))}
          </View>
        )}
      </View>
    );
  }
  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      <View
        style={{
          paddingHorizontal: pad,
          paddingTop: pad,
          gap: 14,
          borderBottomWidth: 1,
          borderBottomColor: theme.colors.border,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 14 }}>
          <View
            style={{
              width: 44,
              height: 44,
              borderRadius: 12,
              backgroundColor: "#2F68EE",
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Icon icon={{ svg: mcpIcon }} size={26} color="#FFFFFF" />
          </View>
          <View style={{ flex: 1, gap: 2 }}>
            <View
              onLayout={({ nativeEvent }) => setTitleHeight(nativeEvent.layout.height)}
              style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}
            >
              <Text style={{ color: c.foreground, fontSize: layout.compact ? 20 : 24, fontWeight: "700" }}>
                MCP Proxy
              </Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={"Choose project, " + scopeLabel(scope)}
                accessibilityState={{ expanded: projectsOpen }}
                disabled={mutation.isPending}
                onPress={() => setProjectsOpen((open) => !open)}
                style={{
                  ...line,
                  flexWrap: "nowrap",
                  maxWidth: "50%",
                  flexShrink: 1,
                  borderRadius: 18,
                  borderWidth: 1,
                  borderColor: c.accent,
                  backgroundColor: c.accent,
                  paddingHorizontal: 12,
                  paddingVertical: 7,
                }}
              >
                <Icon name={scope ? "FolderGit2" : "Globe"} size={16} color={c.accentForeground} />
                <Text numberOfLines={1} ellipsizeMode="middle" style={{ flexShrink: 1, color: c.accentForeground }}>
                  {scopeLabel(scope)}
                </Text>
                <Icon name={projectsOpen ? "ChevronUp" : "ChevronDown"} size={14} color={c.accentForeground} />
              </Pressable>
            </View>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
              Connect MCPs once and share their tools across agents and projects.
            </Text>
          </View>
        </View>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 4 }}>
          {TABS.map((t) => {
            const active = tab === t.id;
            return (
              <Pressable
                key={t.id}
                accessibilityRole="tab"
                accessibilityState={{ selected: active }}
                accessibilityLabel={t.label}
                onPress={() => {
                  reset();
                  setTab(t.id);
                }}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 7,
                  paddingHorizontal: 14,
                  paddingVertical: 10,
                  borderBottomWidth: 2,
                  borderBottomColor: active ? theme.colors.accent : "transparent",
                }}
              >
                <Icon name={t.icon} size={15} color={active ? theme.colors.accent : theme.colors.foregroundMuted} />
                <Text
                  style={{
                    color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                    fontSize: 14,
                    fontWeight: "600",
                  }}
                >
                  {t.label}
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>
      </View>
      <ScrollView
        style={{ flex: 1 }}
        contentContainerStyle={{
          padding: pad,
          paddingBottom: browserMenu ? 180 : pad * 2,
          maxWidth: 1100,
          width: "100%",
          alignSelf: "center",
        }}
      >
        <View style={{ gap: 16 }}>
          {!overview && !edit && button("Add MCP", () => editor(), true)}
          {[error, query.error?.message, ...(data?.errors ?? [])].map((e, i) =>
            e ? (
              <Text key={i} style={{ color: c.statusDanger }}>
                {e}
              </Text>
            ) : null,
          )}
          {overview && (
            <>
              <View style={{ ...line, justifyContent: "space-between" }}>
                {label(
                  query.isPending
                    ? "Loading MCPs…"
                    : rows.filter((r) => r.status === "Connected").length + " of " + rows.length + " MCPs connected",
                  true,
                )}
              </View>
              <View style={{ ...card, padding: 0, gap: 0, overflow: "hidden" }}>
                <ScrollView horizontal contentContainerStyle={{ flexGrow: 1 }}>
                  <View style={{ minWidth: 570, flex: 1 }}>
                    <View style={tableRow}>
                      {["MCP", "Scope", "Status", "Tools"].map((heading, i) => (
                        <Text
                          key={heading}
                          style={{ flex: i === 3 ? 1 : 3, color: c.foregroundMuted, fontWeight: "600", fontSize: 13 }}
                        >
                          {heading}
                        </Text>
                      ))}
                    </View>
                    {rows.map((r) => (
                      <Pressable
                        key={r.id}
                        accessibilityRole="button"
                        accessibilityLabel={"Manage " + r.server.name + " in " + (r.scope || "Global")}
                        onPress={() => {
                          reset();
                          setScope(r.scope);
                          setTab("servers");
                        }}
                        style={{ ...tableRow, borderTopWidth: 1, borderTopColor: c.border }}
                      >
                        <View style={{ flex: 3, gap: 3 }}>
                          <Text style={{ color: c.foreground, fontWeight: "600" }}>{r.server.name}</Text>
                          <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>
                            {r.server.transport.toUpperCase()}
                          </Text>
                        </View>
                        <View style={{ flex: 3, alignItems: "flex-start" }}>
                          <View
                            style={{
                              ...line,
                              flexWrap: "nowrap",
                              gap: 5,
                              paddingHorizontal: 9,
                              paddingVertical: 4,
                              borderRadius: 14,
                              borderWidth: 1,
                              borderColor: r.scope ? c.border : c.accent,
                              maxWidth: "100%",
                            }}
                          >
                            <Icon
                              name={r.scope ? "FolderGit2" : "Globe"}
                              color={r.scope ? c.foregroundMuted : c.accent}
                              size={13}
                            />
                            <Text
                              style={{
                                flexShrink: 1,
                                fontSize: 12,
                                fontWeight: "600",
                                color: r.scope ? c.foreground : c.accent,
                              }}
                            >
                              {scopeLabel(r.scope)}
                            </Text>
                          </View>
                        </View>
                        <Text
                          style={{
                            flex: 3,
                            color:
                              r.status === "Connected"
                                ? c.statusSuccess
                                : r.status === "Disabled"
                                  ? c.foregroundMuted
                                  : c.statusWarning,
                          }}
                        >
                          {r.status}
                        </Text>
                        <Text style={{ flex: 1, color: c.foreground }}>{r.tools.length}</Text>
                      </Pressable>
                    ))}
                  </View>
                </ScrollView>
                {data && !rows.length && <View style={{ padding: 16 }}>{label("No MCPs configured.")}</View>}
              </View>
            </>
          )}
          {tab === "servers" && edit && d && (
            <View style={card}>
              {label(edit.row?.id ? "Edit MCP" : "Add MCP", true)}
              {edit.row
                ? label(d.name)
                : field("Name · letters, digits and hyphens", d.name, (name) => patch({ name }))}
              <View style={line}>
                {(["auto", "http", "sse", "stdio"] as const).map((transport) => (
                  <View key={transport}>
                    {button(
                      { auto: "Auto", http: "Streamable HTTP", sse: "Legacy SSE", stdio: "Local stdio" }[transport],
                      () => {
                        if (transport === d.transport) return;
                        if (transport !== "stdio" && d.transport !== "stdio") return patch({ transport });
                        setKey("");
                        patch({ transport, target: "", auth: transport === "stdio" ? "none" : "auto" });
                      },
                      d.transport === transport,
                    )}
                  </View>
                ))}
              </View>
              {d.transport === "auto" && label("Try Streamable HTTP first, then legacy SSE at the same URL.")}
              {field(d.transport === "stdio" ? "Command" : "MCP URL", d.target, (target) => patch({ target }))}
              {d.transport === "stdio" && field("Arguments · JSON array", args, setArgs)}
              {label("Authentication")}
              <View style={line}>
                {d.transport !== "stdio" && button("Auto", () => patch({ auth: "auto" }), d.auth === "auto")}
                {button("None", () => patch({ auth: "none" }), d.auth === "none")}
                {button("API key", () => patch({ auth: "key" }), d.auth === "key")}
                {d.transport !== "stdio" && button("Browser OAuth", () => patch({ auth: "oauth" }), d.auth === "oauth")}
              </View>
              {d.auth === "auto" &&
                label("Try without credentials first. If required, sign in or enter an API key after saving.")}
              {d.auth === "key" && (
                <>
                  {field(
                    d.transport === "stdio" ? "Environment variable" : "Header · Authorization uses Bearer",
                    d.header,
                    (header) => patch({ header }),
                  )}
                  {field("API key · leave blank to keep an existing key for this endpoint", key, setKey, true)}
                </>
              )}
              {d.auth === "oauth" && label("Save, then choose a browser from Sign in.")}
              {!!scope && label("Saving trusts this definition. Keep secrets out of the URL and arguments.")}
              <View
                style={{
                  ...line,
                  justifyContent: "flex-end",
                  marginTop: 6,
                  paddingTop: 16,
                }}
              >
                <Pressable
                  accessibilityRole="button"
                  disabled={mutation.isPending}
                  onPress={reset}
                  style={{ paddingVertical: 11, paddingHorizontal: 14 }}
                >
                  <Text style={{ color: c.foregroundMuted, fontWeight: "600" }}>Cancel</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  disabled={mutation.isPending}
                  onPress={save}
                  style={{
                    ...line,
                    justifyContent: "center",
                    paddingVertical: 11,
                    paddingHorizontal: 20,
                    borderRadius: 8,
                    backgroundColor: c.accent,
                    opacity: mutation.isPending ? 0.6 : 1,
                  }}
                >
                  <Icon name="Check" size={16} color="white" />
                  <Text style={{ color: "white", fontWeight: "700" }}>{scope ? "Save and trust" : "Save"}</Text>
                </Pressable>
              </View>
            </View>
          )}
          {!edit && tab === "servers" && rows.map(serverCard)}
          {tab === "activity" &&
            (data?.activity.length
              ? data.activity.map((a, i) => (
                  <View key={i} style={card}>
                    {label(a)}
                  </View>
                ))
              : label("No recent activity."))}
        </View>
      </ScrollView>
      {projectsOpen && (
        <View
          style={{
            position: "absolute",
            top: 0,
            bottom: 0,
            left: 0,
            right: 0,
            zIndex: 10,
            paddingHorizontal: pad,
            paddingTop: pad + titleHeight + 6,
          }}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Close project list"
            onPress={() => setProjectsOpen(false)}
            style={{ position: "absolute", top: 0, bottom: 0, left: 0, right: 0 }}
          />
          <View
            style={{
              alignSelf: "flex-end",
              width: 340,
              backgroundColor: c.surface0,
              flexShrink: 1,
              elevation: 6,
              shadowColor: "#000",
              shadowOpacity: 0.22,
              shadowRadius: 12,
              shadowOffset: { width: 0, height: 5 },
              maxWidth: "100%",
              borderWidth: 1,
              borderColor: c.border,
              borderRadius: 12,
              padding: 4,
            }}
          >
            <ScrollView style={{ maxHeight: layout.compact ? 160 : 260 }}>
              {[...new Set(["", ...(data?.projects ?? []), scope])].map((value) => {
                const selected = value === scope;
                return (
                  <Pressable
                    key={value || "global"}
                    accessibilityRole="button"
                    accessibilityLabel={value || "Global"}
                    accessibilityState={{ selected }}
                    onPress={() => {
                      setProjectsOpen(false);
                      if (!selected) {
                        reset();
                        setScope(value);
                      }
                    }}
                    style={({ pressed }) => ({
                      ...line,
                      flexWrap: "nowrap",
                      paddingHorizontal: 12,
                      paddingVertical: 11,
                      borderRadius: 8,
                      backgroundColor: pressed ? c.border : "transparent",
                    })}
                  >
                    <Icon
                      name={value ? "FolderGit2" : "Globe"}
                      color={selected ? c.accent : c.foregroundMuted}
                      size={16}
                    />
                    <Text
                      style={{
                        flex: 1,
                        color: selected ? c.accent : c.foreground,
                        fontWeight: selected ? "600" : "400",
                      }}
                    >
                      {scopeLabel(value)}
                    </Text>
                    {selected && <Icon name="Check" color={c.accent} size={16} />}
                  </Pressable>
                );
              })}
              {query.isPending && label("Loading projects…")}
            </ScrollView>
          </View>
        </View>
      )}
    </View>
  );
}

export function sharedNames(
  keys: Record<string, string>,
  projects: readonly { projectKey?: string; projectCustomName?: string | null }[],
) {
  const result: Record<string, string> = {};
  for (const [path, key] of Object.entries(keys)) {
    const names = new Set(
      projects
        .filter((p) => p.projectKey === key)
        .map((p) => p.projectCustomName)
        .filter((n): n is string => !!n),
    );
    if (names.size === 1) result[path] = [...names][0];
  }
  return result;
}
