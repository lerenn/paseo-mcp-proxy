import {
  useHosts,
  useWorkspaces,
  getPaseoClient,
  useRpc,
  openExternalUrl,
  type PluginScreenProps,
  type PluginSidebarItemProps,
  type PluginIconProps,
} from "@getpaseo/plugin/client";
import { Icon, ScrollView, SidebarRow } from "@getpaseo/plugin/client/ui";
import { useQuery, useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { Platform, Pressable, Text, TextInput, View } from "react-native";
import { mcpIcon, normalViewIcon, compactViewIcon } from "./icons";
import { GroupsTab, placeIcon, type Place } from "./groups";
import { DefinitionDetails } from "./definition";
import {
  attention,
  change,
  read,
  definition,
  callbackUrl,
  instructionLimit,
  mcpId,
  groupName,
  scopeKind,
  workspaceId,
  workspaceScope,
  type Definition,
  type Row,
} from "../shared/contracts";

export const SCREEN_ID = "mcp-proxy";
const TABS = [
  { id: "overview", label: "Overview", icon: "Gauge" },
  { id: "servers", label: "MCPs", icon: "Server" },
  { id: "groups", label: "Groups", icon: "Users" },
  { id: "activity", label: "Activity", icon: "Activity" },
] as const;
type TabId = (typeof TABS)[number]["id"];
export function McpProxySidebarItem({ host, theme, currentScreen, openScreen }: PluginSidebarItemProps) {
  const countRpc = useRpc(attention);
  const { data } = useQuery({
    queryKey: ["mcp-proxy-attention", host.id],
    queryFn: () => countRpc({}),
    refetchInterval: 5000,
  });
  const count = data?.count ?? 0;
  return (
    <SidebarRow
      label="MCP Proxy"
      icon={
        count === 0
          ? { svg: mcpIcon }
          : ({ size, color }: PluginIconProps) => (
              <View style={{ width: size, height: size }}>
                <Icon icon={{ svg: mcpIcon }} size={size} color={color} />
                <View
                  accessibilityLabel={count === 1 ? "1 MCP needs sign-in" : count + " MCPs need sign-in"}
                  style={{
                    position: "absolute",
                    top: -7,
                    right: -7,
                    backgroundColor: theme.colors.statusWarning,
                    borderColor: theme.colors.surface0,
                    borderWidth: 1,
                    minWidth: 15,
                    height: 15,
                    borderRadius: 8,
                    paddingHorizontal: 2,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <Text style={{ fontWeight: "700", fontSize: 10, lineHeight: 13, color: "#161616" }}>
                    {count > 99 ? "99+" : count}
                  </Text>
                </View>
              </View>
            )
      }
      active={currentScreen?.screenId === SCREEN_ID}
      onPress={() => openScreen({ screenId: SCREEN_ID })}
    />
  );
}

const columns = ["MCP", "Scope", "Status", "Tools"] as const;
type Column = (typeof columns)[number];

export function McpProxyScreen({ theme, layout, host, navigation }: PluginScreenProps) {
  const [tab, setTab] = useState<TabId>("overview");
  const [sort, setSort] = useState<{ column: Column; descending: boolean }>({ column: "MCP", descending: false });
  const [compact, setCompact] = useState(false);
  const [titleHeight, setTitleHeight] = useState(34);
  const [projectsOpen, setProjectsOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [scope, setScope] = useState("");
  const [placeSearch, setPlaceSearch] = useState("");
  const [edit, setEdit] = useState<{ row?: Row; d: Definition }>();
  const [args, setArgs] = useState("");
  const [clientId, setClientId] = useState<string>();
  const [clientSecret, setClientSecret] = useState<string | null>("");
  const [port, setPort] = useState("43127");
  const [keyEnv, setKeyEnv] = useState<string>();
  const [secretEnv, setSecretEnv] = useState<string>();
  const [childEnv, setChildEnv] = useState("");
  const [key, setKey] = useState("");
  const [error, setError] = useState("");
  const [browserMenu, setBrowserMenu] = useState("");
  const [callback, setCallback] = useState({ id: "", value: "" });
  // One group per workspace carries its name and project, which plain workspace refs don't.
  const workspaces = useWorkspaces({
    hosts: [host.id],
    where: (w) => !w.background && w.hostId === host.id,
    groupBy: (w) => ({ key: w.id + "\n" + w.projectRootPath, title: w.title || w.name }),
  }).map((g) => {
    const [id, projectRootPath] = g.key.split("\n");
    return { id, projectRootPath, name: g.title || id };
  });
  const own = workspaceId(scope) ? workspaces.find((w) => w.id === workspaceId(scope)) : undefined;
  const workspace = own ?? workspaces.find((w) => w.projectRootPath === scope) ?? workspaces[0];
  const [more, setMore] = useState("");
  const [confirm, setConfirm] = useState("");
  const get = useRpc(read),
    update = useRpc(change);
  const overview = tab === "overview";
  const everywhere = overview || tab === "groups";
  const filter = { scope: everywhere ? "" : scope, overview: everywhere };
  const query = useQuery({
    queryKey: ["mcp-proxy", host.id, filter],
    queryFn: () => get(filter),
    refetchInterval: 3000,
  });
  const browserRoot = (workspaceId(scope) ? own?.projectRootPath : scope) || query.data?.projects[0];
  const canBrowse = !!navigation?.openBrowser && !!(workspace || browserRoot);
  const mutation = useMutation({
    mutationFn: async ({ browser, ...input }: Parameters<typeof update>[0] & { browser?: "default" | "paseo" }) => {
      if (browser !== "paseo") {
        const response = await update(input);
        if (response.url) await openExternalUrl(response.url);
        return;
      }
      if (!navigation?.openBrowser || (!workspace && !browserRoot))
        throw Error("Paseo browser requires a project on this daemon.");
      // Paseo selects the browser network from the owning workspace's host.
      const workspaceId = workspace?.id ?? (await getPaseoClient(host.id).workspaces.open(browserRoot!)).id;
      const { url } = await update(input);
      if (!url) return;
      for (let attempt = 0; ; attempt++) {
        try {
          navigation.openBrowser({ url, workspaceId, serverId: host.id });
          return;
        } catch (error) {
          // The new workspace may take a moment to appear in the desktop session.
          if (
            workspace ||
            attempt >= 15 ||
            !(error instanceof Error) ||
            !error.message.includes("Workspace is unavailable")
          )
            throw error;
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
      }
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
    setPlaceSearch("");
    setEdit(undefined);
    setKey("");
    setClientSecret("");
    setClientId(undefined);
    setPort("43127");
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
  const term = search.trim().toLowerCase();
  const matches = rows.filter(
    ({ server }) => !term || [server.displayName, server.name].some((value) => value?.toLowerCase().includes(term)),
  );
  // Workspace over project over global, as agents see it.
  const rank = (s: string) => ({ global: 0, project: 1, workspace: 2 })[scopeKind(s)];
  const overridden = (r: Row) => rows.some((p) => p.server.name === r.server.name && rank(p.scope) > rank(r.scope));
  const hidden = (r: Row) => r.scope !== scope && !!scope && (data?.disabled.includes(r.server.name) || overridden(r));
  // A global MCP limited to groups this place isn't in.
  const elsewhere = (r: Row) =>
    !r.scope && !!scope && !!r.server.groups && !r.server.groups.includes(data?.group ?? "");
  const groupTitles = (ids: readonly string[]) =>
    ids.map((id) => {
      const g = data?.groups?.find((g) => g.name === id);
      return g ? groupName(g) : id;
    });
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
  const scopeLabel = (value: string): string => {
    const id = workspaceId(value);
    if (id) {
      const w = workspaces.find((w) => w.id === id);
      return data?.workspaces?.[value]?.name || w?.name || "Workspace";
    }
    return (
      aliases.data?.[value] ||
      data?.projectNames?.[value] ||
      (value ? value.split(/[\\/]/).filter(Boolean).slice(-2).join("/") : "Global")
    );
  };
  // Projects and workspaces of this daemon, for the group picker and the place list.
  const places: Place[] = [
    ...(data?.projects ?? []).map((p) => ({ scope: p, name: scopeLabel(p), detail: "Project" })),
    ...workspaces.map((w) => ({
      scope: workspaceScope(w.id),
      name: w.name,
      detail: "Workspace in " + scopeLabel(w.projectRootPath),
    })),
  ];
  const sortControls = columns.map((column) => {
    const title = !overview && column === "MCP" ? "Name" : column;
    const active = sort.column === column;
    return (
      <Pressable
        key={title}
        accessibilityRole="button"
        accessibilityLabel={"Sort by " + title}
        accessibilityState={{ selected: active }}
        accessibilityValue={active ? { text: sort.descending ? "Descending" : "Ascending" } : undefined}
        hitSlop={5}
        style={overview ? { flex: column === "Tools" ? 1 : 3 } : { paddingHorizontal: 6, paddingVertical: 9 }}
        onPress={() => setSort({ column, descending: active ? !sort.descending : column === "Tools" })}
      >
        <Text style={{ color: active ? c.accent : c.foregroundMuted, fontWeight: "600", fontSize: 13 }}>
          {title}
          {active ? (sort.descending ? " ↓" : " ↑") : " ↕"}
        </Text>
      </Pressable>
    );
  });
  const cardScope = (r: Row) =>
    (r.scope !== scope
      ? "Inherited"
      : { global: "Global", project: "Project", workspace: "Workspace" }[scopeKind(scope)]) +
    (!r.scope && r.server.groups ? " · " + groupTitles(r.server.groups).join(", ") : "");
  const cardStatus = (r: Row) =>
    hidden(r)
      ? overridden(r)
        ? "Overridden"
        : "Hidden"
      : elsewhere(r)
        ? "Only for " + groupTitles(r.server.groups!).join(", ")
        : r.status;
  const sortScope = (r: Row) => (overview ? scopeLabel(r.scope) : cardScope(r));
  const sortStatus = (r: Row) => (overview ? r.status : cardStatus(r));
  function compareRows(a: Row, b: Row) {
    const byName = (a.server.displayName ?? a.server.name).localeCompare(
      b.server.displayName ?? b.server.name,
      undefined,
      { sensitivity: "base", numeric: true },
    );
    let order = byName;
    switch (sort.column) {
      case "Scope":
        order = sortScope(a).localeCompare(sortScope(b));
        break;
      case "Status":
        order = sortStatus(a).localeCompare(sortStatus(b));
        break;
      case "Tools":
        order = a.tools.length - b.tools.length;
        break;
    }
    return (sort.descending ? -order : order) || byName;
  }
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
    setKeyEnv(d.keyEnv);
    setSecretEnv(d.oauthClient?.secretEnv);
    setChildEnv(d.env ? JSON.stringify(d.env) : "");
    setClientId(d.oauthClient?.id);
    setPort(String(d.oauthClient?.port ?? 43127));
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
    if (!(d.displayName ?? d.name).trim()) return setError("Enter a display name.");
    if (!d.name) return setError("Include at least one letter from A to Z or a digit to generate an ID.");
    if (!edit?.row?.id && rows.some((r) => r.scope === scope && r.server.name === d.name))
      return setError("An MCP with ID " + d.name + " already exists here. Choose a different display name.");
    if (
      d.auth === "key" &&
      keyEnv === undefined &&
      !key &&
      (!edit?.row?.id ||
        edit.row.status === "Key required" ||
        edit.row.status === "API key required" ||
        edit.row.status === "Authentication required" ||
        edit.row.status === "Sign in required")
    )
      return setError("Enter an API key.");
    const manual = d.auth === "oauth" && clientId !== undefined;
    if (manual && !d.oauthClient?.redirectUri && (!/^\d+$/.test(port) || Number(port) < 1024 || Number(port) > 65535))
      return setError("Enter a callback port from 1024 to 65535.");
    let env;
    if (d.transport === "stdio" && childEnv.trim()) {
      try {
        env = JSON.parse(childEnv);
      } catch {
        return setError("Enter environment variables as a JSON object.");
      }
    }
    const keyRef = d.auth === "key" ? keyEnv : undefined;
    let parsed;
    try {
      parsed = definition.safeParse({
        ...d,
        keyEnv: keyRef,
        env,
        // Keep fields the editor doesn't show, such as scopes.
        oauthClient: manual ? { ...d.oauthClient, id: clientId, port: d.oauthClient?.redirectUri ? d.oauthClient.port : Number(port), secretEnv } : undefined,
        args: d.transport === "stdio" ? JSON.parse(args) : [],
      });
    } catch {
      return setError("Enter arguments as a JSON array of strings.");
    }
    if (!parsed.success) return setError(parsed.error.issues[0].message);
    mutation.mutate({
      scope,
      action: "save",
      name: d.name,
      id: edit?.row?.id || undefined,
      server: parsed.data,
      key: d.auth === "key" && keyRef === undefined ? key : undefined,
      clientSecret:
        manual && secretEnv === undefined
          ? clientSecret === null
            ? null
            : clientSecret.trim() || undefined
          : undefined,
    });
  }
  // Which group this project or workspace is in, changed in place.
  function placeGroup() {
    const id = workspaceId(scope);
    const explicit = data?.groups?.find((g) => (id ? g.workspaces.includes(id) : g.projects.includes(scope)));
    const inherited = !explicit && data?.group ? data.groups.find((g) => g.name === data.group) : undefined;
    const choose = (name: string | null) =>
      mutation.mutate({ action: "setGroup", scope, name: name ?? explicit?.name ?? "none", group: name });
    return (
      <View style={{ ...line, gap: 6 }}>
        {label("Group")}
        {[undefined, ...(data?.groups ?? [])].map((g) => {
          const selected = g ? explicit?.name === g.name : !explicit;
          const title = g ? groupName(g) : inherited ? "Same as project · " + groupName(inherited) : "None";
          return (
            <Pressable
              key={g?.name ?? ""}
              accessibilityRole="button"
              accessibilityLabel={"Group: " + title}
              accessibilityState={{ selected }}
              disabled={mutation.isPending || selected}
              onPress={() => choose(g?.name ?? null)}
              style={{
                ...line,
                gap: 5,
                paddingVertical: 5,
                paddingHorizontal: 11,
                borderRadius: 16,
                borderWidth: 1,
                borderColor: selected ? c.accent : c.border,
                backgroundColor: selected ? c.accent : "transparent",
              }}
            >
              {g && <Icon name="Users" size={13} color={selected ? c.accentForeground : c.foregroundMuted} />}
              <Text style={{ fontSize: 13, color: selected ? c.accentForeground : c.foreground }}>{title}</Text>
            </Pressable>
          );
        })}
      </View>
    );
  }
  function serverCard(r: Row) {
    const s = r.server;
    const local = r.scope === scope;
    const action = (
      action: "trust" | "disconnect" | "connect" | "login" | "remove" | "hide" | "restore" | "disable" | "enable",
    ) => mutation.mutate({ scope, action, id: r.id, name: s.name });
    const menu = browserMenu === r.id;
    const login = (browser: "default" | "paseo") => {
      setBrowserMenu("");
      mutation.mutate({ scope, action: "login", id: r.id, name: s.name, browser });
    };

    const dense = compact && r.trusted && r.status !== "Signing in";

    return (
      <View
        style={[
          card,
          dense && { ...line, paddingVertical: 7, paddingHorizontal: 12, justifyContent: "space-between" },
          menu && { zIndex: 10 },
        ]}
        key={r.id}
      >
        <View style={[line, dense && { flexGrow: 1, flexBasis: 300 }]}>
          <Text
            selectable
            numberOfLines={dense ? 1 : undefined}
            style={{
              color: c.foreground,
              fontSize: dense ? 14 : 16,
              fontWeight: "600",
              flexShrink: 1,
              maxWidth: "100%",
            }}
          >
            {s.displayName ?? s.name}
          </Text>
          {!dense && s.displayName && s.displayName !== s.name && label(s.name)}
          {label((dense ? r.tools.length + " tools" : s.transport.toUpperCase()) + " · " + cardScope(r))}
          <Text
            style={{
              color:
                hidden(r) || elsewhere(r) || r.disabled
                  ? c.foregroundMuted
                  : r.status === "Connected"
                    ? c.statusSuccess
                    : c.statusWarning,
            }}
          >
            {cardStatus(r)}
          </Text>
        </View>
        {!dense && r.trusted && label(s.target + " · " + s.auth + " · " + r.tools.length + " tools")}
        {!r.trusted && (
          <>
            <DefinitionDetails d={s} colors={c} />
            {label(
              scopeKind(r.scope) === "project"
                ? "Trust lets it use the daemon variables it reads. Check them and the project MCP Proxy .env first."
                : "Trust lets it use the daemon variables it reads.",
            )}
            {button("Trust this definition", () => action("trust"), true)}
          </>
        )}
        {tab === "servers" && local && r.trusted && (
          <>
            <View style={{ ...line, justifyContent: "space-between" }}>
              <View style={line}>
                {r.disabled ? (
                  button("Enable", () => action("enable"), true)
                ) : r.status === "Disconnected" ? (
                  button("Reconnect", () => action("connect"), true)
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
                              const unavailable = browser === "paseo" && !canBrowse;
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
                            {!canBrowse && label("Paseo requires the desktop app and a project on this daemon.")}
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
                    {(r.status === "Connected" || r.status.includes("retrying")) &&
                      button("Disconnect", () => action("disconnect"), false, true)}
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
                  "If the browser cannot reach the daemon, paste the full callback URL from its address bar here within ten minutes.",
                )}
                {/* Unmasked so a wrong paste can be seen: the code is single use and useless without this sign-in's PKCE verifier. */}
                {field("Callback URL", callback.id === r.id ? callback.value : "", (value) =>
                  setCallback({ id: r.id, value }),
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
                  : !r.disabled && button("Disable on this daemon", () => action("disable"))}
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
        {tab === "servers" && !local && !overridden(r) && (
          <View style={line}>
            {button(hidden(r) ? "Restore" : "Hide for " + scopeKind(scope), () =>
              action(hidden(r) ? "restore" : "hide"),
            )}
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
                accessibilityLabel={"Choose global, project or workspace, " + scopeLabel(scope)}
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
                <Icon name={placeIcon(scope)} size={16} color={c.accentForeground} />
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
        key={tab}
        style={{ flex: 1 }}
        contentContainerStyle={{
          padding: pad,
          paddingBottom: browserMenu ? 180 : pad * 2,
          maxWidth: 1100,
          width: "100%",
          alignSelf: "center",
        }}
      >
        <View style={{ gap: compact && tab === "servers" && !edit ? 8 : 16 }}>
          {tab === "servers" && !edit && (
            <View style={{ ...line, justifyContent: "space-between" }}>
              <View style={line}>{sortControls}</View>
              <View
                style={{
                  ...line,
                  flexWrap: "nowrap",
                  flexGrow: 1,
                  flexBasis: 210,
                  marginHorizontal: 4,
                  paddingHorizontal: 12,
                  borderRadius: 20,
                  borderWidth: 1,
                  borderColor: c.border,
                }}
              >
                <Icon name="Search" size={16} color={c.foregroundMuted} />
                <TextInput
                  accessibilityLabel="Search MCPs"
                  placeholder="Search MCPs…"
                  placeholderTextColor={c.foregroundMuted}
                  autoCapitalize="none"
                  autoCorrect={false}
                  value={search}
                  onChangeText={setSearch}
                  style={{ flex: 1, minWidth: 0, height: 36, color: c.foreground, fontSize: 14 }}
                />
                {search.length > 0 && (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Clear search"
                    hitSlop={8}
                    onPress={() => setSearch("")}
                  >
                    <Icon name="X" size={16} color={c.foregroundMuted} />
                  </Pressable>
                )}
              </View>
              <View
                style={{
                  marginLeft: "auto",
                  flexDirection: "row",
                  padding: 3,
                  borderWidth: 1,
                  borderColor: c.border,
                  borderRadius: 20,
                  backgroundColor: c.surface0,
                }}
              >
                <View
                  pointerEvents="none"
                  style={{
                    position: "absolute",
                    top: 3,
                    left: 3,
                    width: 40,
                    height: 30,
                    borderRadius: 15,
                    backgroundColor: c.accent,
                    transform: [{ translateX: compact ? 40 : 0 }],
                    ...(Platform.OS === "web" && {
                      transitionProperty: "transform",
                      transitionDuration: "160ms",
                    }),
                  }}
                />
                {(["Normal", "Compact"] as const).map((mode) => {
                  const dense = mode === "Compact";
                  const selected = compact === dense;
                  return (
                    <Pressable
                      key={mode}
                      accessibilityRole="button"
                      accessibilityLabel={mode + " view"}
                      accessibilityState={{ selected }}
                      onPress={() => setCompact(dense)}
                      style={{ width: 40, height: 30, alignItems: "center", justifyContent: "center" }}
                    >
                      <Icon
                        icon={{ svg: dense ? compactViewIcon : normalViewIcon }}
                        size={17}
                        color={selected ? c.accentForeground : c.foregroundMuted}
                      />
                    </Pressable>
                  );
                })}
              </View>
            </View>
          )}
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
                    : rows.filter((r) => r.status === "Connected").length +
                        " of " +
                        rows.filter((r) => !r.disabled).length +
                        " enabled MCPs connected",
                  true,
                )}
              </View>
              <View style={{ ...card, padding: 0, gap: 0, overflow: "hidden" }}>
                <ScrollView horizontal contentContainerStyle={{ flexGrow: 1 }}>
                  <View style={{ minWidth: 570, flex: 1 }}>
                    <View style={tableRow}>{sortControls}</View>
                    {[...rows].sort(compareRows).map((r) => (
                      <Pressable
                        key={r.id}
                        accessibilityRole="button"
                        accessibilityLabel={
                          "Manage " + (r.server.displayName ?? r.server.name) + " in " + (r.scope || "Global")
                        }
                        onPress={() => {
                          reset();
                          setScope(r.scope);
                          setSearch(r.server.displayName ?? r.server.name);
                          setTab("servers");
                        }}
                        style={{ ...tableRow, borderTopWidth: 1, borderTopColor: c.border }}
                      >
                        <View style={{ flex: 3, gap: 3 }}>
                          <Text style={{ color: c.foreground, fontWeight: "600" }}>
                            {r.server.displayName ?? r.server.name}
                          </Text>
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
                              borderColor: r.scope || r.server.groups ? c.border : c.accent,
                              maxWidth: "100%",
                            }}
                          >
                            <Icon
                              name={!r.scope && r.server.groups ? "Users" : placeIcon(r.scope)}
                              color={r.scope || r.server.groups ? c.foregroundMuted : c.accent}
                              size={13}
                            />
                            <Text
                              style={{
                                flexShrink: 1,
                                fontSize: 12,
                                fontWeight: "600",
                                color: r.scope || r.server.groups ? c.foreground : c.accent,
                              }}
                            >
                              {!r.scope && r.server.groups
                                ? groupTitles(r.server.groups).join(", ")
                                : scopeLabel(r.scope)}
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
              {field("Display name", d.displayName ?? d.name, (displayName) =>
                patch({ displayName, name: edit.row ? d.name : mcpId(displayName) }),
              )}
              {label("ID · " + (d.name || "Generated from the display name"))}
              {!scope && (
                <View style={{ gap: 6 }}>
                  {label("Who gets it")}
                  <View style={line}>
                    {button("Every agent", () => patch({ groups: undefined }), !d.groups)}
                    {(data?.groups ?? []).map((g) => (
                      <View key={g.name}>
                        {button(
                          groupName(g),
                          () => {
                            const next = d.groups?.includes(g.name)
                              ? d.groups.filter((n) => n !== g.name)
                              : [...(d.groups ?? []), g.name];
                            patch({ groups: next.length ? next : undefined });
                          },
                          !!d.groups?.includes(g.name),
                        )}
                        <View style={line}>
                          {(["auto", "http", "sse", "stdio"] as const).map((transport) => (
                            <View key={transport}>
                              {button(
                                { auto: "Auto", http: "Streamable HTTP", sse: "Legacy SSE", stdio: "Local stdio" }[
                                  transport
                                ],
                                () => {
                                  if (transport === d.transport) return;
                                  if (transport !== "stdio" && d.transport !== "stdio") return patch({ transport });
                                  setKeyEnv(undefined);
                                  setSecretEnv(undefined);
                                  setChildEnv("");
                                  setKey("");
                                  setClientSecret("");
                                  setClientId(undefined);
                                  setPort("43127");
                                  patch({ transport, target: "", auth: transport === "stdio" ? "none" : "auto" });
                                },
                                d.transport === transport,
                              )}
                            </View>
                          ))}
                        </View>
                        {d.transport === "auto" && label("Try Streamable HTTP first, then legacy SSE at the same URL.")}
                      </View>
                    ))}
                  </View>
                  {label(
                    d.groups
                      ? "Only agents whose workspace or project is in " + groupTitles(d.groups).join(" or ") + "."
                      : "Every agent on this daemon, in any project.",
                  )}
                </View>
              )}
              {field(d.transport === "stdio" ? "Command" : "MCP URL", d.target, (target) => patch({ target }))}
              {d.transport === "stdio" && field("Arguments · JSON array", args, setArgs)}
              {d.transport === "stdio" && field("Child environment · optional JSON object", childEnv, setChildEnv)}
              {label(
                d.transport === "stdio"
                  ? 'Use ${NAME} in commands, arguments or environment values. Example: {"TOKEN":"${MCP_TOKEN}"}'
                  : "Use ${NAME} in URLs or OAuth client IDs. Keep credentials out of URLs.",
              )}
              {label("Variables resolve on the daemon, then in the project and global MCP Proxy .env files.")}
              <View style={{ gap: 6 }}>
                <View style={{ ...line, justifyContent: "space-between" }}>
                  {label("Agent instructions · optional")}
                  {label((d.instructions?.length ?? 0) + " / " + instructionLimit)}
                </View>
                <TextInput
                  accessibilityLabel="Agent instructions"
                  multiline
                  maxLength={instructionLimit}
                  placeholder="Explain when agents should use this MCP."
                  placeholderTextColor={c.foregroundMuted}
                  value={d.instructions ?? ""}
                  onChangeText={(value) => patch({ instructions: value || undefined })}
                  style={{
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor: c.border,
                    color: c.foreground,
                    padding: 10,
                    minHeight: 84,
                    textAlignVertical: "top",
                  }}
                />
                {label("Shared with agents when a session opens. Keep secrets out of this field.")}
              </View>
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
                    d.transport === "stdio" ? "Child variable name" : "Header · Authorization uses Bearer",
                    d.header,
                    (header) => patch({ header }),
                  )}
                  <View style={line}>
                    {button("Stored key", () => setKeyEnv(undefined), keyEnv === undefined)}
                    {button(
                      "Environment variable",
                      () => {
                        setKey("");
                        setKeyEnv(keyEnv ?? "");
                      },
                      keyEnv !== undefined,
                    )}
                  </View>
                  {keyEnv !== undefined
                    ? field("API key variable name", keyEnv, setKeyEnv)
                    : field("API key · leave blank to keep an existing key for this endpoint", key, setKey, true)}
                </>
              )}
              {d.auth === "oauth" && (
                <>
                  <View style={line}>
                    {button(
                      "Automatic registration",
                      () => {
                        setClientId(undefined);
                        setClientSecret("");
                      },
                      clientId === undefined,
                    )}
                    {button("Manual client", () => setClientId(clientId ?? ""), clientId !== undefined)}
                  </View>
                  {clientId !== undefined && (
                    <>
                      {field("Client ID", clientId, setClientId)}
                      <View style={line}>
                        {button("Stored secret", () => setSecretEnv(undefined), secretEnv === undefined)}
                        {button(
                          "Environment variable",
                          () => {
                            setClientSecret("");
                            setSecretEnv(secretEnv ?? "");
                          },
                          secretEnv !== undefined,
                        )}
                      </View>
                      {secretEnv !== undefined
                        ? field("Client secret variable name", secretEnv, setSecretEnv)
                        : field(
                            "Client secret · optional, stored only on this daemon",
                            clientSecret ?? "",
                            setClientSecret,
                            true,
                          )}
                      {secretEnv === undefined &&
                        edit.row?.id &&
                        edit.row.scope === scope &&
                        edit.row.server.oauthClient && (
                          <View style={line}>
                            {label(
                              clientSecret === null
                                ? "Saved secret will be cleared on save."
                                : "Leave blank to keep the secret for the same client and endpoint.",
                            )}
                            {button(clientSecret === null ? "Undo" : "Clear saved secret", () =>
                              setClientSecret(clientSecret === null ? "" : null),
                            )}
                          </View>
                        )}
                      {!data?.callback && !d.oauthClient?.redirectUri && field("Callback port", port, setPort)}
                      {label("Register this redirect URL with your provider")}
                      {label(d.oauthClient?.redirectUri ?? data?.callback ?? callbackUrl(Number(port)), true)}
                    </>
                  )}
                  {label("Save, then choose a browser from Sign in.")}
                </>
              )}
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
          {!edit && tab === "servers" && !!scope && data && placeGroup()}
          {!edit && tab === "servers" && data && term && !matches.length && label("No matching MCPs.")}
          {!edit && tab === "servers" && matches.sort(compareRows).map(serverCard)}
          {!edit && tab === "servers" && (
            <View style={{ marginTop: matches.length ? 16 : 0 }}>{button("Add MCP", () => editor(), true)}</View>
          )}
          {tab === "groups" && (
            <GroupsTab
              theme={theme}
              data={data}
              places={places}
              label={scopeLabel}
              busy={mutation.isPending}
              act={(input) => mutation.mutate(input)}
              open={(value) => {
                reset();
                setScope(value);
                setSearch("");
                setTab("servers");
              }}
            />
          )}
          {tab === "activity" &&
            (data?.activity.length
              ? data.activity.map((a, i) => (
                  <View key={i} style={card}>
                    {label(
                      a
                        .split(" · ")
                        .map((part, j) => (j === 1 && part !== "Global" ? scopeLabel(part) : part))
                        .join(" · "),
                    )}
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
            <View style={{ padding: 6 }}>
              <TextInput
                accessibilityLabel="Search projects and workspaces"
                placeholder="Search projects and workspaces"
                placeholderTextColor={c.foregroundMuted}
                autoCapitalize="none"
                autoCorrect={false}
                value={placeSearch}
                onChangeText={setPlaceSearch}
                style={{
                  height: 34,
                  paddingHorizontal: 10,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: c.border,
                  color: c.foreground,
                  fontSize: 14,
                }}
              />
            </View>
            <ScrollView style={{ maxHeight: layout.compact ? 220 : 340 }}>
              {[
                ...new Set([
                  "",
                  scope,
                  ...(data?.projects ?? []),
                  // Workspaces with their own MCPs or group first; the search reaches every workspace.
                  ...Object.keys(data?.workspaces ?? {}),
                  ...(placeSearch.trim() ? places.map((p) => p.scope) : []),
                ]),
              ]
                .filter((value) => {
                  const term = placeSearch.trim().toLowerCase();
                  return !term || scopeLabel(value).toLowerCase().includes(term);
                })
                .slice(0, 60)
                .map((value) => {
                  const selected = value === scope;
                  const g =
                    value &&
                    data?.groups?.find((g) =>
                      workspaceId(value) ? g.workspaces.includes(workspaceId(value)!) : g.projects.includes(value),
                    );
                  return (
                    <Pressable
                      key={value || "global"}
                      accessibilityRole="button"
                      accessibilityLabel={scopeLabel(value)}
                      accessibilityState={{ selected }}
                      onPress={() => {
                        setProjectsOpen(false);
                        if (!selected) {
                          reset();
                          setScope(value);
                          setSearch("");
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
                      <Icon name={placeIcon(value)} color={selected ? c.accent : c.foregroundMuted} size={16} />
                      <View style={{ flex: 1, minWidth: 0 }}>
                        <Text
                          numberOfLines={1}
                          style={{ color: selected ? c.accent : c.foreground, fontWeight: selected ? "600" : "400" }}
                        >
                          {scopeLabel(value)}
                        </Text>
                        {!!value && (
                          <Text numberOfLines={1} style={{ color: c.foregroundMuted, fontSize: 12 }}>
                            {(workspaceId(value)
                              ? "Workspace in " +
                                scopeLabel(
                                  data?.workspaces?.[value]?.project ??
                                    workspaces.find((w) => w.id === workspaceId(value))?.projectRootPath ??
                                    "",
                                )
                              : "Project") + (g ? " · " + groupName(g) : "")}
                          </Text>
                        )}
                      </View>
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
