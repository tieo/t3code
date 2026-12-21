import { useAtomValue } from "@effect/atom-react";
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
import { Fragment, useEffect, useSyncExternalStore } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useSecondClock } from "../../lib/useSecondClock.ts";
import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { workspaceConnections } from "../../state/threadList.ts";
import { environmentProjects, environmentThreadShells } from "../../state/threads.ts";
import { Icon } from "../../ui/Icon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";
import { useTheme } from "../../ui/theme.ts";
import { formatAge } from "../zen/zenPresentation.ts";
import { agendaAtom } from "./useAgenda.ts";

const sessions = candidateSessions(serverEnvironment);
export function AgendaSuggestionsScreen() {
  const route = useRoute(),
    navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const params = route.params as AgendaSuggestionsParams;
  const theme = useTheme(),
    m = useMessages(),
    insets = useSafeArea("bottom");
  const now = useSecondClock(true, (ms) => Math.floor(ms / 60000) * 60000);
  const age = (at: string) => formatAge(Math.max(0, Math.floor((now - Date.parse(at)) / 60000)), m);
  const projects = useAtomValue(environmentProjects.projectsAtom);
  const shells = useAtomValue(environmentThreadShells.visibleThreadShellsAtom);
  const push = () => navigation.push("AgendaSuggestions", { ...params, sessionKey: route.key });
  const data = useAtomValue(agendaAtom);
  const environments = useAtomValue(workspaceConnections.environmentsAtom);
  const feeds = suggestionFeeds(params, environments, shells);
  const session = useAtomValue(sessions(params.sessionKey ?? route.key));
  const state = useSyncExternalStore(session.subscribe, session.snapshot);
  const detailPage = params.sessionKey !== undefined;
  const writable = useEnvironmentScope(
    state.detail?.items[0]?.ref.environmentId ?? null,
    AuthOrchestrationOperateScope,
  );
  useEffect(() => {
    if (!detailPage) session.sync(feeds, data.hosts);
  }, [session, feeds, data.hosts, detailPage]);
  useEffect(() => (detailPage ? session.close : undefined), [detailPage, session]);
  const { scope } = params;
  const subtitle = [
    typeof scope === "object"
      ? projects.find(
          (project) =>
            project.environmentId === scope.environmentId && project.id === scope.projectId,
        )?.title
      : m(agendaScopes[scope]),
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
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar title={{ text: m(suggestionsTitle), subtitle }} />
      <ScrollPage paddingBottom={insets.bottom + 16} paddingHorizontal={14}>
        {controls.map(({ key, title, subtitle: label, press, selected, body }) => {
          const content = (
            <View layout={{ paddingTop: 8, paddingBottom: 8, gap: 4 }}>
              {label && (
                <Text fontSize={13} color={theme.secondary}>
                  {label}
                </Text>
              )}
              <Text
                fontSize={body ? 16 : 15}
                color={
                  selected ? theme.done : press && !state.busy ? theme.primary : theme.foreground
                }
              >
                {title}
              </Text>
            </View>
          );
          return press ? (
            <Pressable
              key={key}
              layout={{ minHeight: 48, justifyContent: "center" }}
              onPress={() => {
                if (!session.snapshot().busy) press();
              }}
            >
              {selected && <Icon name="checkmark" size={16} color={theme.done} />}
              {content}
            </Pressable>
          ) : (
            <Fragment key={key}>{content}</Fragment>
          );
        })}
      </ScrollPage>
    </View>
  );
}
