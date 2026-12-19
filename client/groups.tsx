import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import type { z } from "zod";
import { groupName, mcpId, workspaceId, workspaceScope, type change, type Group, type read } from "../shared/contracts";

type Data = z.output<typeof read.output>;
type Change = z.input<typeof change.input>;
// A project or workspace that can be put in a group.
export type Place = { scope: string; name: string; detail?: string };

export const placeIcon = (scope: string) => (!scope ? "Globe" : workspaceId(scope) ? "GitBranch" : "FolderGit2");

// One card per group: what is in it, and which MCPs its agents get.
export function GroupsTab(props: {
  theme: PluginScreenProps["theme"];
  data?: Data;
  places: Place[];
  label: (scope: string) => string;
  busy: boolean;
  act: (input: Change) => void;
  open: (scope: string) => void;
}) {
  const { theme, data, places, label, busy, act, open } = props;
  const c = theme.colors;
  const [adding, setAdding] = useState("");
  const [search, setSearch] = useState("");
  const [renaming, setRenaming] = useState({ group: "", value: "" });
  const [confirm, setConfirm] = useState("");
  const [fresh, setFresh] = useState("");
  const groups = data?.groups ?? [];
  const everyone = (data?.rows ?? []).filter((r) => !r.scope && !r.server.groups);
  const groupOf = (scope: string) => {
    const id = workspaceId(scope);
    return groups.find((g) => (id ? g.workspaces.includes(id) : g.projects.includes(scope)));
  };
  const count = (n: number, noun: string) => (n ? n + " " + noun + (n === 1 ? "" : "s") : "");
  const members = (g: Group) => [...g.projects, ...g.workspaces.map(workspaceScope)];
  const text = (value: string, style: object = {}) => (
    <Text style={{ color: c.foregroundMuted, fontSize: 13, ...style }}>{value}</Text>
  );
  const pill = (
    key: string,
    icon: string,
    title: string,
    onPress?: () => void,
    remove?: () => void,
    accent = false,
  ) => (
    <View
      key={key}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        maxWidth: "100%",
        paddingLeft: 10,
        paddingRight: remove ? 4 : 10,
        paddingVertical: 5,
        borderRadius: 16,
        borderWidth: 1,
        borderColor: accent ? c.accent : c.border,
        backgroundColor: c.surface1,
      }}
    >
      <Pressable
        accessibilityRole={onPress ? "button" : undefined}
        accessibilityLabel={onPress ? "Open " + title + " MCPs" : undefined}
        disabled={!onPress}
        onPress={onPress}
        style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 1 }}
      >
        <Icon name={icon} size={13} color={accent ? c.accent : c.foregroundMuted} />
        <Text numberOfLines={1} style={{ color: accent ? c.accent : c.foreground, fontSize: 13, flexShrink: 1 }}>
          {title}
        </Text>
      </Pressable>
      {remove && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={"Take " + title + " out of the group"}
          disabled={busy}
          hitSlop={6}
          onPress={remove}
          style={{ padding: 3 }}
        >
          <Icon name="X" size={13} color={c.foregroundMuted} />
        </Pressable>
      )}
    </View>
  );
  const small = (title: string, onPress: () => void, tone?: string, accessibilityLabel?: string) => (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? title}
      disabled={busy}
      onPress={onPress}
      style={({ pressed }) => ({
        paddingVertical: 6,
        paddingHorizontal: 10,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: c.border,
        opacity: pressed || busy ? 0.7 : 1,
      })}
    >
      <Text style={{ color: tone ?? c.foreground, fontSize: 13, fontWeight: "600" }}>{title}</Text>
    </Pressable>
  );
  const input = (value: string, onChangeText: (v: string) => void, placeholder: string, onSubmit?: () => void) => (
    <TextInput
      accessibilityLabel={placeholder}
      autoCapitalize="none"
      autoCorrect={false}
      placeholder={placeholder}
      placeholderTextColor={c.foregroundMuted}
      value={value}
      onChangeText={onChangeText}
      onSubmitEditing={onSubmit}
      style={{
        flexGrow: 1,
        flexBasis: 180,
        minWidth: 0,
        height: 36,
        paddingHorizontal: 10,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: c.border,
        color: c.foreground,
        fontSize: 14,
      }}
    />
  );
  function picker(g: Group) {
    const term = search.trim().toLowerCase();
    const choices = places
      .filter((p) => !members(g).includes(p.scope))
      .filter((p) => !term || (p.name + " " + (p.detail ?? "")).toLowerCase().includes(term))
      .slice(0, 30);
    return (
      <View style={{ gap: 8, padding: 10, borderRadius: 10, borderWidth: 1, borderColor: c.border }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          {input(search, setSearch, "Search projects and workspaces")}
          {small("Done", () => setAdding(""))}
        </View>
        {choices.map((p) => {
          const other = groupOf(p.scope);
          return (
            <Pressable
              key={p.scope}
              accessibilityRole="button"
              accessibilityLabel={"Put " + p.name + " in " + groupName(g)}
              disabled={busy}
              onPress={() => act({ action: "setGroup", scope: p.scope, name: g.name, group: g.name })}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: 10,
                paddingVertical: 8,
                paddingHorizontal: 8,
                borderRadius: 8,
                backgroundColor: pressed ? c.surface2 : "transparent",
              })}
            >
              <Icon name={placeIcon(p.scope)} size={15} color={c.foregroundMuted} />
              <View style={{ flex: 1, minWidth: 0 }}>
                <Text numberOfLines={1} style={{ color: c.foreground, fontSize: 14 }}>
                  {p.name}
                </Text>
                {!!p.detail && text(p.detail, { fontSize: 12 })}
              </View>
              {other && text("Moves from " + groupName(other), { fontSize: 12 })}
              <Icon name="Plus" size={15} color={c.accent} />
            </Pressable>
          );
        })}
        {!choices.length && text(term ? "No matching projects or workspaces." : "Everything here is in this group.")}
      </View>
    );
  }
  return (
    <View style={{ gap: 16 }}>
      {text(
        "Agents get global MCPs for everyone, plus the MCPs of the group their workspace is in. A workspace's own group wins over its project's.",
      )}
      {groups.map((g) => {
        const own = (data?.rows ?? []).filter((r) => !r.scope && r.server.groups?.includes(g.name));
        const inside = members(g);
        const editingName = renaming.group === g.name;
        return (
          <View
            key={g.name}
            accessibilityLabel={"Group " + groupName(g)}
            style={{ borderWidth: 1, borderColor: c.border, borderRadius: 12, padding: 16, gap: 14 }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
              <Icon name="Users" size={18} color={c.accent} />
              {editingName ? (
                input(
                  renaming.value,
                  (value) => setRenaming({ group: g.name, value }),
                  "Group name",
                  () => {
                    if (!renaming.value.trim()) return;
                    act({ action: "renameGroup", scope: "", name: g.name, group: renaming.value.trim() });
                    setRenaming({ group: "", value: "" });
                  },
                )
              ) : (
                <Text style={{ color: c.foreground, fontSize: 17, fontWeight: "700", flexShrink: 1 }}>
                  {groupName(g)}
                </Text>
              )}
              {!editingName &&
                text(
                  [
                    count(g.projects.length, "project"),
                    count(g.workspaces.length, "workspace"),
                    count(own.length, "MCP"),
                  ]
                    .filter(Boolean)
                    .join(" · ") || "Empty",
                )}
              <View style={{ flexDirection: "row", gap: 6, marginLeft: "auto" }}>
                {editingName ? (
                  <>
                    {small("Cancel", () => setRenaming({ group: "", value: "" }))}
                    {small("Save", () => {
                      if (!renaming.value.trim()) return;
                      act({ action: "renameGroup", scope: "", name: g.name, group: renaming.value.trim() });
                      setRenaming({ group: "", value: "" });
                    })}
                  </>
                ) : confirm === g.name ? (
                  <>
                    {small("Keep", () => setConfirm(""), undefined, "Keep " + groupName(g))}
                    {small(
                      "Remove " + groupName(g),
                      () => {
                        setConfirm("");
                        act({ action: "removeGroup", scope: "", name: g.name });
                      },
                      c.statusDanger,
                    )}
                  </>
                ) : (
                  <>
                    {small(
                      "Rename",
                      () => setRenaming({ group: g.name, value: groupName(g) }),
                      undefined,
                      "Rename " + groupName(g),
                    )}
                    {small("Remove", () => setConfirm(g.name), c.statusDanger, "Remove " + groupName(g))}
                  </>
                )}
              </View>
            </View>
            {confirm === g.name &&
              text(
                (inside.length || own.length
                  ? "Its projects and workspaces leave it, and its MCPs go back to everyone. "
                  : "") + "This can't be undone.",
                { color: c.statusDanger },
              )}
            <View style={{ gap: 8 }}>
              {text("In this group", { fontWeight: "600", color: c.foreground })}
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
                {inside.map((scope) =>
                  pill(
                    scope,
                    placeIcon(scope),
                    label(scope),
                    () => open(scope),
                    () => act({ action: "setGroup", scope, name: g.name, group: null }),
                  ),
                )}
                {!inside.length && text("No projects or workspaces yet.")}
                {adding !== g.name &&
                  small(
                    "Add project or workspace",
                    () => {
                      setSearch("");
                      setAdding(g.name);
                    },
                    c.accent,
                    "Add a project or workspace to " + groupName(g),
                  )}
              </View>
              {adding === g.name && picker(g)}
            </View>
            <View style={{ gap: 8 }}>
              {text("MCPs its agents get", { fontWeight: "600", color: c.foreground })}
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
                {own.map((r) => pill(r.id, "Plug", r.server.displayName ?? r.server.name, undefined, undefined, true))}
                {!own.length && text("None only for " + groupName(g) + ".")}
              </View>
              {text(
                everyone.length
                  ? "And every global MCP: " +
                      everyone.map((r) => r.server.displayName ?? r.server.name).join(", ") +
                      "."
                  : "No global MCPs for everyone.",
              )}
            </View>
          </View>
        );
      })}
      <View style={{ flexDirection: "row", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
        {input(fresh, setFresh, "New group name", () => {
          if (!mcpId(fresh)) return;
          act({ action: "addGroup", scope: "", name: mcpId(fresh), group: fresh });
          setFresh("");
        })}
        <Pressable
          accessibilityRole="button"
          disabled={busy || !mcpId(fresh)}
          onPress={() => {
            act({ action: "addGroup", scope: "", name: mcpId(fresh), group: fresh });
            setFresh("");
          }}
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            paddingVertical: 9,
            paddingHorizontal: 14,
            borderRadius: 8,
            backgroundColor: c.accent,
            opacity: busy || !mcpId(fresh) ? 0.6 : 1,
          }}
        >
          <Icon name="Plus" size={15} color={c.accentForeground} />
          <Text style={{ color: c.accentForeground, fontWeight: "700" }}>Add group</Text>
        </Pressable>
      </View>
    </View>
  );
}
