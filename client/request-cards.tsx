import { useRpc, type PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import type { z } from "zod";
import {
  change,
  read,
  groupName,
  scopeKind,
  workspaceId,
  type groupCard,
  type trustCard,
  type Definition,
} from "../shared/contracts";
import { DefinitionDetails } from "./definition";

type Theme = PluginTimelineItemProps<unknown>["theme"];
type ReadData = z.output<typeof read.output>;

// Where a scope is, in the words the screen uses.
export function placeLabel(scope: string, data?: ReadData) {
  if (!scope) return "Global";
  if (workspaceId(scope)) return data?.workspaces[scope]?.name || "this workspace";
  return data?.projectNames?.[scope] || scope.split(/[\\/]/).filter(Boolean).slice(-2).join("/");
}

function Frame(props: {
  theme: Theme;
  icon: string;
  iconColor?: string;
  title: string;
  lines: { text: string; tone?: string; mono?: boolean }[];
  // Details under the text; the actions then sit under them.
  body?: ReactNode;
  actions?: ReactNode;
}) {
  const c = props.theme.colors;
  return (
    <View
      style={{
        marginVertical: 6,
        padding: 12,
        gap: 10,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: c.border,
        backgroundColor: c.surface1,
        flexDirection: "row",
        flexWrap: "wrap",
        alignItems: "center",
        justifyContent: "space-between",
      }}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "flex-start",
          gap: 10,
          flexShrink: 1,
          minWidth: 220,
          ...(props.body ? { flexBasis: "100%" } : {}),
        }}
      >
        <View style={{ paddingTop: 1 }}>
          <Icon name={props.icon} size={18} color={props.iconColor ?? c.foregroundMuted} />
        </View>
        <View style={{ flex: props.body ? 1 : undefined, flexShrink: 1, gap: 3 }}>
          <Text style={{ color: c.foreground, fontWeight: "600", fontSize: 14 }}>{props.title}</Text>
          {props.lines.map((l, i) => (
            <Text
              key={i}
              selectable={l.mono}
              style={{
                color: l.tone ?? c.foregroundMuted,
                fontSize: l.mono ? 12 : 13,
                fontFamily: l.mono ? "monospace" : undefined,
              }}
            >
              {l.text}
            </Text>
          ))}
          {props.body && <View style={{ marginTop: 6 }}>{props.body}</View>}
        </View>
      </View>
      {props.actions && (
        <View style={{ flexDirection: "row", gap: 8, ...(props.body ? { marginLeft: "auto" } : {}) }}>
          {props.actions}
        </View>
      )}
    </View>
  );
}

function Button(props: {
  theme: Theme;
  label: string;
  for: string;
  plain?: boolean;
  busy: boolean;
  onPress: () => void;
}) {
  const c = props.theme.colors;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label + ", " + props.for}
      disabled={props.busy}
      onPress={props.onPress}
      style={({ pressed }) => ({
        paddingVertical: 8,
        paddingHorizontal: 13,
        borderRadius: 8,
        borderWidth: props.plain ? 1 : 0,
        borderColor: c.border,
        backgroundColor: props.plain ? "transparent" : c.accent,
        opacity: pressed || props.busy ? 0.8 : 1,
      })}
    >
      <Text style={{ color: props.plain ? c.foreground : c.accentForeground, fontWeight: "600", fontSize: 13 }}>
        {props.label}
      </Text>
    </Pressable>
  );
}

function useScope(hostId: string, scope: string, done: (d: ReadData) => boolean) {
  const get = useRpc(read);
  return useQuery({
    queryKey: ["mcp-proxy", hostId, { scope }],
    queryFn: () => get({ scope }),
    refetchInterval: (q) => (q.state.data && done(q.state.data) ? 30000 : 3000),
  });
}

// An agent added a project or workspace MCP. Only this exact definition is trusted by the button.
export function TrustCard({ host, theme, item }: PluginTimelineItemProps<z.infer<typeof trustCard.schema>>) {
  const { scope, name, title, id } = item.data;
  const c = theme.colors;
  const update = useRpc(change);
  const find = (d: ReadData) => d.rows.find((r) => r.scope === scope && r.server.name === name);
  const query = useScope(host.id, scope, (d) => !!find(d)?.trusted);
  const row = query.data && find(query.data);
  const act = useMutation({
    mutationFn: (action: "trust" | "remove") => update({ action, scope, name, id }),
    onSuccess: () => void query.refetch(),
  });
  const where = (scopeKind(scope) === "workspace" ? "workspace " : "project ") + placeLabel(scope, query.data);
  const error = act.error?.message ?? query.error?.message;
  if (!query.data && !error)
    return <Frame theme={theme} icon="ShieldQuestion" title={"Trust " + title} lines={[{ text: " " }]} />;
  if (!row || (row.id !== id && !row.trusted))
    return (
      <Frame
        theme={theme}
        icon="ShieldQuestion"
        title={"Trust " + title}
        lines={[
          {
            text: error ?? (row ? "It changed after this request. Review it in MCP Proxy." : "This MCP was removed."),
            tone: error ? c.statusDanger : undefined,
          },
        ]}
      />
    );
  if (row.trusted)
    return (
      <Frame
        theme={theme}
        icon="ShieldCheck"
        iconColor={c.statusSuccess}
        title={title + " is trusted in " + where}
        lines={[
          {
            text: row.status + (row.status === "Connected" ? " · " + row.tools.length + " tools" : ""),
            tone: row.status === "Connected" ? c.statusSuccess : undefined,
          },
        ]}
      />
    );
  const s = row.server;
  const local = s.transport === "stdio";
  return (
    <Frame
      theme={theme}
      icon="ShieldQuestion"
      iconColor={c.statusWarning}
      title={"An agent added " + title + " to " + where}
      lines={[
        {
          text: local
            ? "Trusting runs this command on this computer with Paseo's access."
            : "Agents here get its tools once you trust it" +
              (s.auth === "oauth" || s.auth === "auto" ? " and sign in." : "."),
        },
        ...(error ? [{ text: error, tone: c.statusDanger }] : []),
      ]}
      body={<DefinitionDetails d={s} colors={c} />}
      actions={
        <>
          <Button
            theme={theme}
            label="Remove"
            for={title}
            plain
            busy={act.isPending}
            onPress={() => act.mutate("remove")}
          />
          <Button theme={theme} label="Trust" for={title} busy={act.isPending} onPress={() => act.mutate("trust")} />
        </>
      }
    />
  );
}

// An agent asked to put its workspace or project in a group. Only the user's press does it.
export function GroupCard({ host, theme, item }: PluginTimelineItemProps<z.infer<typeof groupCard.schema>>) {
  const { scope, title, group, groupTitle } = item.data;
  const c = theme.colors;
  const update = useRpc(change);
  const member = (d: ReadData) => {
    const id = workspaceId(scope);
    return d.groups.find((g) => (id ? g.workspaces.includes(id) : g.projects.includes(scope)));
  };
  const query = useScope(host.id, scope, (d) => member(d)?.name === group);
  const act = useMutation({
    mutationFn: () => update({ action: "setGroup", scope, name: group, group }),
    onSuccess: () => void query.refetch(),
  });
  const data = query.data;
  const target = data?.groups.find((g) => g.name === group);
  const now = data && member(data);
  const kind = scopeKind(scope) === "workspace" ? "workspace" : "project";
  const error = act.error?.message ?? query.error?.message;
  const label = target ? groupName(target) : groupTitle;
  if (now?.name === group)
    return (
      <Frame
        theme={theme}
        icon="CircleCheck"
        iconColor={c.statusSuccess}
        title={title + " is in " + label}
        lines={[{ text: "New agents here get the " + label + " MCPs." }]}
      />
    );
  if (data && !target)
    return (
      <Frame
        theme={theme}
        icon="Users"
        title={"Put " + title + " in " + groupTitle}
        lines={[{ text: "This group was removed." }]}
      />
    );
  const mcps = (data?.rows ?? [])
    .filter((r) => !r.scope && r.server.groups?.includes(group))
    .map((r) => r.server.displayName ?? r.server.name);
  return (
    <Frame
      theme={theme}
      icon="Users"
      iconColor={c.accent}
      title={"Put " + kind + " " + title + " in " + label + "?"}
      lines={[
        { text: mcps.length ? "Its agents get " + mcps.join(", ") + "." : "No MCPs are limited to " + label + " yet." },
        ...(now ? [{ text: "It leaves " + groupName(now) + "." }] : []),
        ...(error ? [{ text: error, tone: c.statusDanger }] : []),
      ]}
      actions={
        data && (
          <Button
            theme={theme}
            label={"Put in " + label}
            for={title}
            busy={act.isPending}
            onPress={() => act.mutate()}
          />
        )
      }
    />
  );
}
