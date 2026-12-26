import {
  agendaAnsweredEntryView,
  loadingAgendaAnswered,
  settleAgendaAnswered,
  type AgendaAnsweredList,
} from "@t3tools/client-runtime/state/agenda-answered";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { msg } from "gt-i18n";
import { useEffect, useState } from "react";
import { useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useSecondClock } from "../../lib/useSecondClock.ts";
import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useBottomInset } from "../../ui/bottomInsets.ts";
import { useTheme } from "../../ui/theme.ts";
import { formatAge } from "../zen/zenPresentation.ts";
import { useOpenThread } from "./AgendaScreen.tsx";

/** The decisions already answered, newest first; an entry opens its thread. */
export function AgendaAnsweredScreen() {
  const { environmentId } = useRoute().params as DetailRoutes["AgendaAnswered"];
  const m = useMessages();
  const theme = useTheme();
  const bottomInset = useBottomInset();
  const openThread = useOpenThread();
  const now = useSecondClock(true, (ms) => Math.floor(ms / 60000) * 60000);
  const [{ list, phase }, setView] = useState(loadingAgendaAnswered);

  const readFrom = (from: AgendaAnsweredList) =>
    runAtomCommand(appAtomRegistry, serverEnvironment.agendaAnswered, {
      environmentId,
      input: from.next ? { before: from.next } : {},
    });
  const loadMore = () => {
    setView({ list, phase: "loading" });
    void readFrom(list).then((result) => setView(settleAgendaAnswered(list, result)));
  };
  useEffect(() => {
    let current = true;
    void runAtomCommand(appAtomRegistry, serverEnvironment.agendaAnswered, {
      environmentId,
      input: {},
    }).then((result) => {
      if (current) setView(settleAgendaAnswered(loadingAgendaAnswered.list, result));
    });
    return () => {
      current = false;
    };
  }, [environmentId]);

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar title={{ text: m(msg("Answered")) }} />
      <ScrollPage paddingBottom={bottomInset + 16} paddingHorizontal={14}>
        {phase === "loading" && <ActivityIndicator />}
        {phase === "failed" && (
          <Pressable
            layout={{ minHeight: 48, justifyContent: "center" }}
            onPress={() => loadMore()}
          >
            <Text fontSize={15} color={theme.primary}>
              {m(msg("The answered decisions could not be read. Retry"))}
            </Text>
          </Pressable>
        )}
        {phase === "idle" && list.items.length === 0 && (
          <Text fontSize={15} color={theme.secondary}>
            {m(msg("No answered decisions"))}
          </Text>
        )}
        {list.items.map((item) => {
          const view = agendaAnsweredEntryView(item);
          return (
            <Pressable
              key={view.id}
              layout={{ minHeight: 48, paddingTop: 8, paddingBottom: 8, gap: 4 }}
              onPress={() =>
                openThread({
                  environmentId,
                  threadId: view.threadId,
                  title: view.title ?? "",
                })
              }
            >
              <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                <View layout={{ flex: 1 }}>
                  <Text fontSize={15} color={theme.foreground} numberOfLines={1}>
                    {view.title ?? m(msg("Untitled"))}
                  </Text>
                </View>
                <Text fontSize={12} color={theme.secondary}>
                  {formatAge(
                    Math.max(0, Math.floor((now - Date.parse(view.answeredAt)) / 60000)),
                    m,
                  )}
                </Text>
              </View>
              {view.questions.map((question) => (
                <View
                  key={question.id}
                  layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}
                >
                  {view.questions.length > 1 && (
                    <Text fontSize={13} color={theme.secondary}>
                      {String(question.number)}
                    </Text>
                  )}
                  <View layout={{ flex: 1 }}>
                    <Text fontSize={13} color={theme.secondary} numberOfLines={1}>
                      {question.subject}
                    </Text>
                  </View>
                  <Text fontSize={13} color={theme.foreground} numberOfLines={1}>
                    {question.picked ?? (question.answered ? m(msg("Answered")) : m(msg("Open")))}
                  </Text>
                </View>
              ))}
            </Pressable>
          );
        })}
        {list.next !== null && (
          <Pressable
            layout={{ minHeight: 48, justifyContent: "center", alignItems: "center" }}
            onPress={() => {
              if (phase !== "loading") loadMore();
            }}
          >
            <Text fontSize={15} color={theme.primary}>
              {m(msg("Show more"))}
            </Text>
          </Pressable>
        )}
      </ScrollPage>
    </View>
  );
}
