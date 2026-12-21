import { openExternalUrl, useRpc, type PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import type { z } from "zod";
import { change, read, signInLink, type signInCard } from "../shared/contracts";
import { signInView } from "./sign-in-state";

type Data = z.infer<typeof signInCard.schema>;

// The card an agent puts in its chat with mcp_proxy_sign_in. Status comes from the daemon, so it stays current.
export function SignInCard({ host, theme, item }: PluginTimelineItemProps<Data>) {
  const { scope, name, title } = item.data;
  const c = theme.colors;
  const [url, setUrl] = useState(item.data.url);
  const [pasted, setPasted] = useState("");
  const get = useRpc(read),
    update = useRpc(change),
    link = useRpc(signInLink);
  const query = useQuery({
    queryKey: ["mcp-proxy", host.id, { scope }],
    queryFn: () => get({ scope }),
    refetchInterval: (q) =>
      q.state.data?.rows.some((r) => r.server.name === name && r.scope === scope && r.status === "Connected")
        ? 30000
        : 2000,
  });
  const row = query.data?.rows.find((r) => r.server.name === name && r.scope === scope);
  const renew = useMutation({
    mutationFn: async () => {
      const { url } = await update({
        action: "login",
        scope,
        name,
        id: row?.id,
      });
      if (url) {
        setUrl(url);
        await openExternalUrl(url);
      }
    },
    onSuccess: () => void query.refetch(),
  });
  const cancel = useMutation({
    mutationFn: () => update({ action: "cancelLogin", scope, name, id: row?.id }),
    onSuccess: () => void query.refetch(),
  });
  // The browser couldn't reach this computer after consent: finish with the address it ended on.
  const finish = useMutation({
    mutationFn: () => link({ id: row!.id, callback: pasted.trim() }),
    onSuccess: () => {
      setPasted("");
      void query.refetch();
    },
  });
  const busy = renew.isPending || cancel.isPending || finish.isPending;
  const { text, tone: toneName, connected, waiting, retry, cancelled, paste } = signInView(row, !!query.data, url);
  const error = renew.error ?? cancel.error ?? finish.error;
  const tone = toneName === "success" ? c.statusSuccess : toneName === "muted" ? c.foregroundMuted : c.statusWarning;
  const button = (label: string, onPress: () => void, plain = false) => (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label + ", " + title}
      disabled={busy}
      onPress={onPress}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 7,
        paddingVertical: 8,
        paddingHorizontal: 13,
        borderRadius: 8,
        borderWidth: plain ? 1 : 0,
        borderColor: c.border,
        backgroundColor: plain ? "transparent" : c.accent,
        opacity: pressed || busy ? 0.8 : 1,
      })}
    >
      {!plain && <Icon name="ExternalLink" size={15} color="white" />}
      <Text
        style={{
          color: plain ? c.foreground : "white",
          fontWeight: "600",
          fontSize: 13,
        }}
      >
        {label}
      </Text>
    </Pressable>
  );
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
          alignItems: "center",
          gap: 10,
          flexShrink: 1,
          minWidth: 200,
        }}
      >
        <Icon
          name={connected ? "CircleCheck" : "KeyRound"}
          size={18}
          color={connected ? c.statusSuccess : c.foregroundMuted}
        />
        <View style={{ flexShrink: 1, gap: 2 }}>
          <Text
            style={{
              color: c.foreground,
              fontWeight: "600",
              fontSize: 14,
            }}
          >
            Sign in to {title}
          </Text>
          <Text style={{ color: tone, fontSize: 13 }}>{error ? error.message : text || " "}</Text>
        </View>
      </View>
      {waiting && (
        <View style={{ flexDirection: "row", gap: 8 }}>
          {button("Cancel", () => cancel.mutate(), true)}
          {button("Open sign-in page", () => void openExternalUrl(url))}
        </View>
      )}
      {retry && button(cancelled ? "Sign in again" : "New link", () => renew.mutate())}
      {paste && (
        <View style={{ flexBasis: "100%", gap: 6 }}>
          <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>
            Browser can't load the page after sign-in? Paste the address it ended on.
          </Text>
          <View style={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
            <TextInput
              value={pasted}
              onChangeText={setPasted}
              placeholder="http://localhost:…/callback?code=…"
              placeholderTextColor={c.foregroundMuted}
              autoCapitalize="none"
              autoCorrect={false}
              accessibilityLabel={"Address after sign-in, " + title}
              onSubmitEditing={() => pasted.trim() && finish.mutate()}
              style={{
                flex: 1,
                minWidth: 0,
                paddingVertical: 7,
                paddingHorizontal: 10,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: c.border,
                color: c.foreground,
                fontSize: 13,
              }}
            />
            {button("Finish", () => pasted.trim() && finish.mutate(), true)}
          </View>
        </View>
      )}
    </View>
  );
}
