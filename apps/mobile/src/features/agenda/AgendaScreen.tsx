import { StackActions, useNavigation, useNavigationState } from "@react-navigation/native";
import { agendaScopeStatus, type AgendaHostState } from "@t3tools/client-runtime/state/agenda";
import {
  agendaEtaDisplay,
  agendaBlockedTarget,
} from "@t3tools/client-runtime/state/agenda-stage-v3";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId, type ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useEffect, useState } from "react";
import { Linking, Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { useHardwareBack } from "../../lib/backHandler";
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
import "./agendaServerActionsLive";
import { AgendaFilter } from "./AgendaFilter";
import { useAgendaV3 } from "./useAgendaV3";
import { useAnswerDismiss } from "./useAnswerDismiss";
import { SymbolView } from "../../components/ui/AppSymbol";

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
  const age = useCompactAge();
  const current = useCurrentChat();
  const call = useAgendaCall();
  const openThread = useOpenAgendaThread();
  const [query, setQuery] = useState("");
  const [answeredHost, setAnsweredHost] = useState<EnvironmentId | null>(null);
  const [scanHost, setScanHost] = useState<EnvironmentId | null>(null);
  const {
    data,
    list,
    rows,
    now,
    selectFilter,
    filter,
    host,
    project,
    projectOptions,
    projectNames,
    loadMore,
  } = useAgendaV3({
    current,
    query,
  });
  const answerDismiss = useAnswerDismiss();

  const open = (key: string) =>
    navigation.dispatch(StackActions.push("AgendaItem", { key, current, query }));
  const environmentOf = (key: string) => rows.get(key)?.environmentId ?? null;

  const callHost = agendaCallHost({
    filter,
    chat: current?.environmentId ?? null,
    connected: [...data.hosts.keys()],
  });
  const focused = call.subject
    ? agendaSpokenRow(
        data.rows.filter((row) => row.environmentId === agendaCall.host()),
        call.subject,
      )
    : null;
  const spoken = focused && list.review.keys.includes(focused.key) ? focused : null;
  const view = agendaCallView(call);
  const callEnvironment = callHost === null ? null : EnvironmentId.make(callHost);
  const canScan = useAtomValue(serverEnvironment.agendaAssistantScanPermission(callEnvironment));
  useHardwareBack(query !== "", () => {
    setQuery("");
    return true;
  });
  const toggleCall = () => agendaCall.toggle(callHost);
  const scopeStatus = agendaScopeStatus(data, list.scope, current?.environmentId, filter);
  const { unavailableHost, known, loading } = scopeStatus;

  return (
    <View className="flex-1" style={{ backgroundColor: colors.bg }}>
      <AppBar
        title={gt`Agenda`}
        leading={<AgendaOrbButton call={call} onPress={toggleCall} />}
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
                      scope: project
                        ? { environmentId: project.environmentId, projectId: project.projectId }
                        : "all",
                      current,
                      host: filter,
                    }),
                  ),
              },
              {
                id: "answered",
                icon: "checkmark.circle",
                title: gt`Answered`,
                disabled: callEnvironment === null,
                onPress: () => setAnsweredHost(callEnvironment),
              },
              {
                id: "scan",
                icon: "arrow.clockwise",
                title: gt`Scan sessions`,
                disabled: callEnvironment === null || !canScan || scanHost !== null,
                onPress: () => setScanHost(callEnvironment),
              },
              ...(unavailableHost
                ? [
                    {
                      id: "connections",
                      title: gt`Unavailable: ${{ host: unavailableHost }}`,
                      onPress: () => navigation.navigate("Connections"),
                    },
                  ]
                : []),
            ],
          },
        ]}
        onBack={() => navigation.goBack()}
      />
      <View className="flex-row gap-2 px-4 py-1">
        <AgendaFilter
          label={gt`All hosts`}
          value={host}
          options={data.hostStates.map((entry) => ({
            id: entry.environmentId,
            title: entry.host,
            unavailable: entry.status === "unavailable",
          }))}
          onSelect={(id) => selectFilter(id, null)}
        />
        <AgendaFilter
          label={gt`All projects`}
          value={project?.id ?? null}
          options={projectOptions}
          onSelect={(id) => selectFilter(host, id)}
        />
      </View>
      {scanHost ? <AgendaScan environmentId={scanHost} onClose={() => setScanHost(null)} /> : null}
      {loading ? (
        <HostStatusStrip
          hosts={scopeStatus.hosts}
          onOpen={() => navigation.navigate("Connections")}
        />
      ) : null}
      {list.review.count > 0 ? (
        <View className="items-center border-b py-1.5" style={{ borderColor: colors.line }}>
          <Pressable
            accessibilityRole="button"
            className="min-h-[44px] flex-row items-center gap-2 rounded-full px-5"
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
      <AgendaListView
        key={JSON.stringify([host, project?.id])}
        sections={list.sections}
        scope={list.scope}
        now={now}
        footerSpace={insets.bottom + (view !== "idle" || call.failure ? 168 : 96)}
        emptyLabel={gt`Nothing needs you`}
        known={known}
        loading={loading}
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
        onOpenRow={open}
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
            subject={spoken?.text ?? ""}
            position={
              call.subject ? { index: call.subject.index, total: call.subject.total } : null
            }
            call={call}
            onOpen={() => spoken && open(spoken.key)}
            onToggle={toggleCall}
          />
        ) : null}
      </View>
      {answeredHost ? (
        <AgendaAnswered
          environmentId={answeredHost}
          back={() => setAnsweredHost(null)}
          openThread={(threadId) => {
            setAnsweredHost(null);
            openThread(answeredHost, threadId);
          }}
        />
      ) : null}
    </View>
  );
}

/** Per-host loading strip shown under the header while any host the scope reads has not answered yet. */
function HostStatusStrip({
  hosts,
  onOpen,
}: {
  readonly hosts: readonly AgendaHostState[];
  readonly onOpen: () => void;
}) {
  const gt = useGT();
  const colors = useZenColors();
  const [tickNow, setTickNow] = useState(() => Date.now());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- updates elapsed seconds once per second while hosts are still loading
  useEffect(() => {
    const timer = setInterval(() => setTickNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return (
    <Pressable
      accessibilityRole="button"
      className="mx-4 mt-1.5 mb-0.5 flex-row flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border px-3 py-2"
      style={{ backgroundColor: colors.panel, borderColor: colors.line }}
      onPress={onOpen}
    >
      {hosts.map((entry) => {
        const seconds = Math.max(0, Math.floor((tickNow - entry.since) / 1000));
        if (entry.status === "answered") {
          return (
            <View
              key={entry.environmentId}
              accessibilityLabel={gt`${{ host: entry.host }} answered: ${{ count: entry.count }} items`}
              className="flex-row items-center gap-1"
            >
              <SymbolView name="checkmark" size={13} tintColor={colors.muted} />
              <Text style={{ color: colors.muted, fontSize: 12 }}>
                {`${entry.host} ${entry.count}`}
              </Text>
            </View>
          );
        }
        if (entry.status === "loading") {
          return (
            <View
              key={entry.environmentId}
              accessibilityLabel={gt`${{ host: entry.host }} is connected, its items are on the way`}
              className="flex-row items-center gap-1"
            >
              <SymbolView name="clock" size={13} tintColor={colors.ink} />
              <Text style={{ color: colors.ink, fontSize: 12 }}>{`${entry.host} ${seconds}s`}</Text>
            </View>
          );
        }
        if (entry.status === "connecting") {
          return (
            <View
              key={entry.environmentId}
              accessibilityLabel={gt`Connecting to ${{ host: entry.host }}`}
              className="flex-row items-center gap-1"
            >
              <SymbolView name="cable.connector" size={13} tintColor={colors.ink} />
              <Text style={{ color: colors.ink, fontSize: 12 }}>{`${entry.host} ${seconds}s`}</Text>
            </View>
          );
        }
        return null;
      })}
    </Pressable>
  );
}
