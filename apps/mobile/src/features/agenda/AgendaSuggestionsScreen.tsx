import { useAtomValue } from "@effect/atom-react";
import { LegendList } from "@legendapp/list/react-native";
import {
  StackActions,
  type StaticScreenProps,
  useNavigation,
  useRoute,
} from "@react-navigation/native";
import {
  agendaHosts,
  agendaScopes,
  candidateSessions,
  suggestionControls,
  suggestionFeeds,
  suggestionsTitle,
  type AgendaSuggestionsParams,
} from "@t3tools/client-runtime/state/agenda";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import { useEffect } from "react";
import { View, Pressable } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { AppBar } from "../../components/ui/AppBar";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { useMessages } from "gt-react-native";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { useNowMinuteMs } from "../../lib/clock";
import { useProjects, useVisibleThreadShells } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { workspaceConnections } from "../../state/workspace";
import { useSyncExternalStore } from "react";
import { useCompactAge } from "./useCompactAge";
import { useZenColors } from "../zen-overview/ZenStyle";
import { agendaAtom } from "./useAgendaV3";

const sessions = candidateSessions(serverEnvironment);
export function AgendaSuggestionsScreen({ route }: StaticScreenProps<AgendaSuggestionsParams>) {
  const m = useMessages();
  const navigation = useNavigation(),
    params = route.params;
  const colors = useZenColors(),
    insets = useSafeAreaInsets();
  const now = useNowMinuteMs(),
    compact = useCompactAge();
  const age = (at: string) => compact((now - Date.parse(at)) / 60000);
  const projects = useProjects(),
    shells = useVisibleThreadShells();
  const routeKey = useRoute().key;
  const push = () =>
    navigation.dispatch(
      StackActions.push("AgendaSuggestions", { ...params, sessionKey: routeKey }),
    );
  const data = useAtomValue(agendaAtom);
  const environments = useAtomValue(workspaceConnections.environmentsAtom);
  const feeds = suggestionFeeds(params, environments, shells);
  const session = useAtomValue(sessions(params.sessionKey ?? routeKey));
  const state = useSyncExternalStore(session.subscribe, session.snapshot);
  const detailPage = params.sessionKey !== undefined;
  const writable = useEnvironmentScope(
    state.detail?.items[0]?.ref.environmentId ?? null,
    AuthOrchestrationOperateScope,
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the mounted list owns the live subscriptions while its detail is pushed
  useEffect(() => {
    if (!detailPage) session.sync(feeds, data.hosts);
  }, [session, feeds, data.hosts, detailPage]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a native pop releases the excerpt and cancels pending reads
  useEffect(() => (detailPage ? session.close : undefined), [detailPage, session]);
  const { scope } = params;
  const subtitle = [
    typeof scope === "object"
      ? projects.find((p) => p.environmentId === scope.environmentId && p.id === scope.projectId)
          ?.title
      : m(agendaScopes[scope === "all" ? "all" : "project"]),
    params.host ? agendaHosts(environments).find((h) => h.id === params.host)?.title : null,
  ]
    .filter(Boolean)
    .join(" · ");
  const controls = suggestionControls(
    m,
    session,
    state,
    feeds,
    data.hosts,
    new Map(projects.map((p) => [JSON.stringify([p.environmentId, p.id]), p.title])),
    detailPage,
    writable,
    (ref) => {
      if (session.snapshot().busy) return;
      void session.open(ref);
      push();
    },
    age,
  );
  return (
    <View className="flex-1" style={{ backgroundColor: colors.bg }}>
      <AppBar title={m(suggestionsTitle)} subtitle={subtitle} onBack={() => navigation.goBack()} />
      <LegendList
        renderScrollComponent={NativeScrollView}
        data={controls}
        keyExtractor={(row) => row.key}
        contentContainerStyle={{ paddingBottom: insets.bottom + 16 }}
        renderItem={({ item: { title, subtitle: label, press, selected, body } }) => {
          const content = (
            <View className="flex-1 gap-1 px-4 py-2">
              {label && <Text style={{ fontSize: 13, color: colors.muted }}>{label}</Text>}
              <Text
                selectable={!!body}
                style={{
                  fontSize: body ? 16 : 15,
                  color: selected ? colors.mint : press && !state.busy ? colors.zen : colors.ink,
                }}
              >
                {title}
              </Text>
            </View>
          );
          return press ? (
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ selected, disabled: state.busy }}
              disabled={state.busy}
              className="min-h-[48px] flex-row items-center"
              style={{ backgroundColor: selected ? colors.selected : colors.bg }}
              onPress={press}
            >
              {content}
              {selected && (
                <View className="pr-4">
                  <SymbolView name="checkmark" size={16} tintColor={colors.mint} />
                </View>
              )}
            </Pressable>
          ) : (
            <View className="flex-row">{content}</View>
          );
        }}
      />
    </View>
  );
}
