import { Icon } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { reference, type Definition } from "../shared/contracts";

type Colors = { foreground: string; foregroundMuted: string; border: string; surface0: string };

// The daemon variables a definition reads, e.g. ${MCP_TOKEN} in its address or arguments.
export function variables(d: Definition) {
  const text = [d.target, ...d.args, ...Object.values(d.env ?? {})].join("\n");
  const names = [...text.matchAll(reference)].map((m) => m[1]);
  if (d.keyEnv) names.push(d.keyEnv);
  if (d.oauthClient?.secretEnv) names.push(d.oauthClient.secretEnv);
  return [...new Set(names)];
}

// What someone trusting this definition needs to know, as label and value pairs.
export function facts(d: Definition) {
  const local = d.transport === "stdio";
  const rows: { label: string; value: string; mono?: boolean }[] = [];
  if (local) {
    rows.push({ label: "Runs", value: [d.target, ...d.args].join(" "), mono: true });
    rows.push({ label: "Reaches", value: "This computer, with Paseo's access" });
  } else {
    rows.push({ label: "Address", value: d.target, mono: true });
    let host = "";
    try {
      host = new URL(d.target).host;
    } catch {}
    if (host) rows.push({ label: "Reaches", value: host });
  }
  rows.push({
    label: "Sign-in",
    value:
      d.auth === "oauth"
        ? "Browser sign-in" + (d.oauthClient ? " with client " + d.oauthClient.id : "")
        : d.auth === "key"
          ? d.keyEnv
            ? "API key from " + d.keyEnv
            : "API key you enter"
          : d.auth === "auto"
            ? "Browser sign-in or API key, if it asks"
            : "None",
  });
  const vars = variables(d);
  if (vars.length) rows.push({ label: "Reads", value: vars.join(", "), mono: true });
  if (d.env && Object.keys(d.env).length)
    rows.push({ label: "Passes", value: Object.keys(d.env).join(", "), mono: true });
  return rows;
}

// Readable fields first; the full definition only on request.
export function DefinitionDetails({ d, colors: c }: { d: Definition; colors: Colors }) {
  const [open, setOpen] = useState(false);
  return (
    <View style={{ gap: 5, alignSelf: "stretch" }}>
      {facts(d).map((f) => (
        <View key={f.label} style={{ flexDirection: "row", gap: 10, alignItems: "baseline" }}>
          <Text style={{ width: 62, flexShrink: 0, color: c.foregroundMuted, fontSize: 12 }}>{f.label}</Text>
          <Text
            selectable
            style={{
              flex: 1,
              minWidth: 0,
              color: c.foreground,
              fontSize: f.mono ? 12 : 13,
              fontFamily: f.mono ? "monospace" : undefined,
            }}
          >
            {f.value}
          </Text>
        </View>
      ))}
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen(!open)}
        style={{ flexDirection: "row", alignItems: "center", gap: 4, alignSelf: "flex-start", paddingVertical: 4 }}
      >
        <Icon name={open ? "ChevronDown" : "ChevronRight"} size={14} color={c.foregroundMuted} />
        <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>{open ? "Hide definition" : "Show definition"}</Text>
      </Pressable>
      {open && (
        <Text
          selectable
          style={{
            fontFamily: "monospace",
            fontSize: 12,
            color: c.foreground,
            padding: 10,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: c.border,
            backgroundColor: c.surface0,
          }}
        >
          {JSON.stringify(d, null, 2)}
        </Text>
      )}
    </View>
  );
}
