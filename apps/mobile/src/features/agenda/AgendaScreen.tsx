import { StackActions, useNavigation, useNavigationState } from "@react-navigation/native";
import { agendaEmptyState, agendaUnavailableHost } from "@t3tools/client-runtime/state/agenda";
import {
  agendaEtaDisplay,
  agendaBlockedTarget,
} from "@t3tools/client-runtime/state/agenda-stage-v3";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Linking, Pressable, View, useWindowDimensions } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { useHardwareBack } from "../../lib/backHandler";
import { useProjects } from "../../state/entities";
import { useCompactAge } from "./useCompactAge";
import { useZenColors } from "../zen-overview/ZenStyle";
import { agendaCall, useAgendaCall } from "./agendaCall";
import { agendaCallHost, agendaCallView, agendaSpokenRow } from "./agendaModel";
import { agendaTargetRef, useOpenAgendaThread } from "./AgendaNavigation";
import { AgendaListView } from "./AgendaListView";
import { AgendaAnswered } from "./AgendaAnswered";
import { AgendaScan } from "./AgendaScan";
import { serverEnvironment } from "../../state/server";
import { useAtomValue } from "@effect/atom-react";
import { AgendaCallFailureRow, AgendaMiniBar, AgendaOrbButton } from "./AgendaOrb";
import { AgendaScopeSegments } from "./AgendaScopeSegments";
import { AgendaTrack } from "./AgendaTrack";
import "./agendaServerActionsLive";
import { useAgendaV3 } from "./useAgendaV3";
import { useAnswerDismiss } from "./useAnswerDismiss";
import { SymbolView } from "../../components/ui/AppSymbol";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

// Back, orb, search and more take ~224 dp in the AppBar; keep the 3-segment pill below it on phones so "All projects" never clips.
const INLINE_SCOPE_MIN_WIDTH = 560;

/** The current chat is the Thread route this screen was pushed from, if there is one. */
function useCurrentChat(): ScopedThreadRef | null {
  const previous = useNavigationState((state) => state.routes[state.index - 1]);
  const params = previous?.name === "Thread" ? previous.params : undefined;
  return params &&
    "threadId" in params &&
    "environmentId" in params &&
    typeof params.environmentId === "string" &&
    typeof params.threadId === "string"
    ? scopeThreadRef(EnvironmentId.make(params.environmentId), ThreadId.make(params.threadId))
    : null;
}

export function AgendaScreen() {
  const gt = useGT();
  const colors = useZenColors();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const age = useCompactAge();
  const current = useCurrentChat();
  const call = useAgendaCall();
  const openThread = useOpenAgendaThread();
  const projects = useProjects();
  const [query, setQuery] = useState("");
  const [answeredOpen, setAnsweredOpen] = useState(false);
  const [scanning, setScanning] = useState(false);
  const { data, list, rows, now, select, selectHost, host, loadMore } = useAgendaV3({
    current,
    query,
  });
  const answerDismiss = useAnswerDismiss();

  const open = (key: string) =>
    navigation.dispatch(StackActions.push("AgendaItem", { key, current }));
  const environmentOf = (key: string) => rows.get(key)?.environmentId ?? null;
  const subjectOf = (key: string) =>
    list.sections.flatMap((s) => s.rows).find((r) => r.key === key)?.subject ?? "";
  const projectNames = new Map(
    projects.map((p) => [JSON.stringify([p.environmentId, p.id]), p.title]),
  );
  const hosts = [...data.hosts];

  const allRows = list.sections.flatMap((section) => section.rows);
  const spoken = agendaSpokenRow(allRows, call.subject);
  const callHost = agendaCallHost({
    filter: host,
    chat: current?.environmentId ?? null,
    connected: [...data.hosts.keys()],
  });
  const view = agendaCallView(call);
  const callEnvironment = callHost === null ? null : EnvironmentId.make(callHost);
  const canScan = useAtomValue(serverEnvironment.agendaAssistantScanPermission(callEnvironment));
  const inline = width >= INLINE_SCOPE_MIN_WIDTH;
  const scopeControl = (
    <AgendaScopeSegments
      selected={list.scope}
      segments={list.segments}
      iconOnly={false}
      onSelect={select}
    />
  );
  useHardwareBack(query !== "", () => {
    setQuery("");
    return true;
  });
  const toggleCall = () => agendaCall.toggle(callHost);
  const unavailableHost = agendaUnavailableHost(
    data.unavailable,
    list.scope,
    current?.environmentId,
  );

  return (
    <View className="flex-1" style={{ backgroundColor: colors.bg }}>
      <AppBar
        title={gt`Agenda`}
        leading={<AgendaOrbButton call={call} onPress={toggleCall} />}
        titleContent={inline ? scopeControl : null}
        search={{
          value: query,
          onChangeText: setQuery,
          placeholder: gt`Search`,
          mode: "collapsible",
        }}
        menus={[
          {
            title: gt`More`,
            icon: "ellipsis",
            items: [
              {
                id: "suggestions",
                icon: "text.bubble.fill",
                title: gt`Suggestions`,
                onPress: () =>
                  navigation.dispatch(
                    StackActions.push("AgendaSuggestions", {
                      scope: list.scope === "chat" ? "thread" : list.scope,
                      current,
                      host,
                    }),
                  ),
              },
              {
                id: "answered",
                icon: "checkmark.circle",
                title: gt`Answered`,
                disabled: callEnvironment === null,
                onPress: () => setAnsweredOpen(true),
              },
              {
                id: "scan",
                icon: "arrow.clockwise",
                title: gt`Scan sessions`,
                disabled: callEnvironment === null || !canScan || scanning,
                onPress: () => setScanning(true),
              },
              ...(hosts.length > 1
                ? [
                    {
                      id: "hosts",
                      title: gt`Host`,
                      inline: true,
                      items: [
                        {
                          id: "host:all",
                          title: gt`All hosts`,
                          selected: host === null,
                          onPress: () => selectHost(null),
                        },
                        ...hosts.map(([id, label]) => ({
                          id: `host:${id}`,
                          title: label,
                          selected: host === id,
                          onPress: () => selectHost(id),
                        })),
                      ],
                    },
                  ]
                : []),
            ],
          },
        ]}
        onBack={() => navigation.goBack()}
      />
      {inline ? null : <View className="px-4 py-1">{scopeControl}</View>}
      {scanning && callEnvironment ? (
        <AgendaScan environmentId={callEnvironment} onClose={() => setScanning(false)} />
      ) : null}
      {unavailableHost ? (
        <Pressable
          accessibilityRole="button"
          className="mx-4 mt-1.5 mb-0.5 flex-row items-center gap-2 rounded-xl border px-3 py-2"
          style={{ backgroundColor: colors.panel, borderColor: colors.line }}
          onPress={() => navigation.navigate("Connections")}
        >
          <SymbolView name="wifi.slash" size={16} tintColor={colors.gold} />
          <Text numberOfLines={1} className="flex-1" style={{ color: colors.ink, fontSize: 13 }}>
            {gt`Unavailable: ${{ host: unavailableHost }}`}
          </Text>
          <SymbolView name="chevron.right" size={14} tintColor={colors.muted} />
        </Pressable>
      ) : null}
      <AgendaTrack
        ticks={list.track.ticks.map((key) => ({ key, subject: subjectOf(key) }))}
        blocks={list.track.blocks.length}
        litKey={list.track.ticks[0] ?? null}
        onOpen={open}
      />
      <AgendaListView
        sections={list.sections}
        scope={list.scope}
        now={now}
        litKey={list.track.ticks[0] ?? null}
        footerSpace={insets.bottom + (view !== "idle" || call.failure ? 168 : 96)}
        emptyLabel={list.scope === "chat" ? gt`This chat has no open items` : gt`Nothing needs you`}
        emptyState={agendaEmptyState(data, list.scope, current?.environmentId)}
        projectName={(row) =>
          row.projectId
            ? (projectNames.get(JSON.stringify([row.environmentId, row.projectId])) ?? null)
            : null
        }
        eta={(key) => {
          const row = rows.get(key);
          return row?.kind === "request" && (row.state === "in_progress" || row.state === "blocked")
            ? agendaEtaDisplay(row.etaState)
            : null;
        }}
        blockedTarget={(key) => agendaBlockedTarget(rows.get(key)?.blockedOn)}
        age={(at) => age((now - Date.parse(at)) / 60000)}
        onLoadMore={loadMore}
        dismiss={answerDismiss}
        onOpenRow={(key) => {
          const row = rows.get(key);
          const message = row?.kind === "answer" ? row.answer?.message : null;
          if (row && message) {
            openThread(EnvironmentId.make(row.environmentId), message.threadId, message.messageId);
          } else open(key);
        }}
        onOpenThread={(key, threadId) => {
          const environmentId = environmentOf(key);
          if (environmentId) openThread(EnvironmentId.make(environmentId), threadId);
        }}
        onBlocked={(key, target) => {
          const environmentId = environmentOf(key);
          const ref = agendaTargetRef(target);
          if (environmentId && ref) {
            openThread(EnvironmentId.make(environmentId), ref.threadId, ref.messageId);
          }
        }}
        onEta={(key) => {
          const environmentId = environmentOf(key);
          const quote = rows.get(key)?.etaState?.quote;
          if (environmentId && quote) {
            openThread(EnvironmentId.make(environmentId), quote.threadId, quote.messageId);
          }
        }}
      />
      <View
        className="absolute inset-x-0 bottom-0"
        style={{ paddingBottom: insets.bottom }}
        pointerEvents="box-none"
      >
        {list.review.count > 0 ? (
          <View className="items-center pb-3" pointerEvents="box-none">
            <Pressable
              accessibilityRole="button"
              className="min-h-[48px] flex-row items-center gap-2 rounded-full px-5"
              style={{ backgroundColor: colors.zen }}
              onPress={() => list.review.keys[0] && open(list.review.keys[0])}
            >
              <SymbolView name="play.fill" size={14} tintColor={colors.primaryText} />
              <Text style={{ color: colors.primaryText }}>
                {gt`Review ${{ count: list.review.count }}`}
              </Text>
            </Pressable>
          </View>
        ) : null}
        {call.failure ? (
          <View style={{ backgroundColor: colors.panel }}>
            <AgendaCallFailureRow
              failure={call.failure}
              pending={view === "pending"}
              onAllow={() => void Linking.openSettings()}
              onRetry={() => agendaCall.retry(callHost)}
              onPickVoice={() => navigation.dispatch(StackActions.push("SettingsVoice"))}
              onEnd={() => agendaCall.driver.end()}
            />
          </View>
        ) : view !== "idle" ? (
          <AgendaMiniBar
            subject={spoken?.subject ?? ""}
            position={
              call.subject ? { index: call.subject.index, total: call.subject.total } : null
            }
            call={call}
            onOpen={() => spoken && open(spoken.key)}
            onToggle={toggleCall}
          />
        ) : null}
      </View>
      {answeredOpen && callEnvironment ? (
        <AgendaAnswered
          environmentId={callEnvironment}
          back={() => setAnsweredOpen(false)}
          openThread={(threadId) => {
            setAnsweredOpen(false);
            openThread(callEnvironment, threadId);
          }}
        />
      ) : null}
    </View>
  );
}
