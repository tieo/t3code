import { useGT } from "gt-react-native";
import { ScrollView, View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { useZenColors } from "../zen-overview/ZenStyle";
import type { AgendaChatMessage } from "./agendaModel";

/** The deciding thread's last messages, newest at the bottom, receded behind the dock. */
export function AgendaChatFeed(props: { readonly messages: readonly AgendaChatMessage[] }) {
  const gt = useGT();
  const colors = useZenColors();
  if (props.messages.length === 0) {
    return (
      <View className="flex-1 items-center justify-center px-6">
        <Text style={{ color: colors.muted }}>{gt`No messages yet`}</Text>
      </View>
    );
  }
  return (
    <ScrollView
      className="flex-1"
      contentContainerStyle={{ justifyContent: "flex-end", flexGrow: 1 }}
    >
      <View className="gap-2 px-4 py-2">
        {props.messages.map((message) => (
          <View key={message.id} className={message.role === "user" ? "items-end" : "items-start"}>
            <View
              className="max-w-[88%] rounded-2xl px-3 py-2"
              style={{ backgroundColor: message.role === "user" ? colors.selected : colors.panel }}
            >
              <Text selectable numberOfLines={12} style={{ color: colors.ink }}>
                {message.text}
              </Text>
            </View>
          </View>
        ))}
      </View>
    </ScrollView>
  );
}
