import { useNavigation, StackActions, type StaticScreenProps } from "@react-navigation/native";
import { agendaRowSource } from "@t3tools/client-runtime/state/agenda";
import {
  agendaBlockedTarget,
  agendaEtaDisplay,
  agendaQueuePosition,
  agendaQueueStep,
} from "@t3tools/client-runtime/state/agenda-stage-v3";
import type { AgendaRowViewV3 } from "@t3tools/client-runtime/state/agenda-v3";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ThreadId,
  isWebUrl,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Linking, Platform, View } from "react-native";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { EmptyState } from "../../components/ui/EmptyState";
import { uuidv4 } from "../../lib/uuid";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { enqueueThreadOutboxMessage } from "../../state/thread-outbox";
import { useProjects } from "../../state/entities";
import { useCompactAge } from "./useCompactAge";
import { useZenColors } from "../zen-overview/ZenStyle";
import { agendaCall, useAgendaCall } from "./agendaCall";
import { agendaCallHost, agendaCallView } from "./agendaModel";
import { useCallLevels } from "./useCallLevels";
import { agendaTargetRef, useOpenAgendaThread } from "./AgendaNavigation";
import { AgendaActDetail, AgendaAnswerDetail } from "./AgendaAnswerActDetail";
import { AgendaDecisionView } from "./AgendaDecisionView";
import { AgendaCallFailureRow, AgendaCallRow, AgendaCallTypeRow } from "./AgendaOrb";
import { AgendaRequestDetail } from "./AgendaRequestDetail";
import { AgendaScopeSegments } from "./AgendaScopeSegments";
import { formatClock } from "./agendaModel";
import "./agendaServerActionsLive";
import { useActionDone } from "./useAnswerDismiss";
import { useAgendaV3 } from "./useAgendaV3";

export type AgendaItemParams = {
  readonly key: string;
  readonly current: ScopedThreadRef | null;
  readonly query?: string;
};

/**
 * An opened item in the stream of the list's rows. The item stays as the user found it while
 * he reads, answers or types: nothing that arrives replaces or moves it.
 */
export function AgendaItemScreen({ route }: StaticScreenProps<AgendaItemParams>) {
  const gt = useGT();
  const colors = useZenColors();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const age = useCompactAge();
  const call = useAgendaCall();
  const callView = agendaCallView(call);
  const levels = useCallLevels(call.phase === "listening" || call.phase === "hearing");
  const [typed, setTyped] = useState("");
  const openThread = useOpenAgendaThread();
  const projects = useProjects();
  const projectNames = new Map(
    projects.map((p) => [JSON.stringify([p.environmentId, p.id]), p.title]),
  );
  const { current } = route.params;
  const [activeKey, setActiveKey] = useState(route.params.key);
  const { list, rows, now, select, data, host, later, toggleLater } = useAgendaV3({
    current,
    query: route.params.query ?? "",
    opened: activeKey,
  });
  const callHost = agendaCallHost({
    filter: host,
    chat: current?.environmentId ?? null,
    connected: [...data.hosts.keys()],
  });

  const { keys, opened: live } = list.review;
  const deferred = later.includes(activeKey);
  const position = agendaQueuePosition(keys, activeKey);
  const next = agendaQueueStep(keys, activeKey, 1);
  const previous = agendaQueueStep(keys, activeKey, -1);
  const { held, control: done } = useActionDone(
    activeKey,
    live,
    rows.get(activeKey),
    next,
    (target) => {
      if (target && keys.includes(target)) setActiveKey(target);
      else navigation.goBack();
    },
  );
  const view = held?.view ?? live;
  const raw = held?.raw ?? rows.get(activeKey);

  const threadLine = (row: AgendaRowViewV3) => ({
    source:
      list.scope === "all"
        ? agendaRowSource(
            row.host,
            row.projectId
              ? (projectNames.get(JSON.stringify([row.environmentId, row.projectId])) ?? null)
              : null,
          )
        : null,
    threadTitle: row.title,
    age: age((now - Date.parse(row.at)) / 60000),
    absoluteTime: formatClock(row.at, now),
    onOpenThread: row.threadId
      ? () => openThread(EnvironmentId.make(row.environmentId), row.threadId ?? "")
      : null,
  });
  const goLater = () => {
    toggleLater(activeKey);
    if (deferred) return;
    if (next) setActiveKey(next);
    else navigation.goBack();
  };

  let body = (
    <EmptyState
      variant="plain"
      title={gt`This item is gone`}
      detail={gt`The assistant no longer lists it.`}
      actionLabel={gt`Back to the list`}
      onAction={() => navigation.goBack()}
    />
  );
  if (view && raw) {
    const swipe = {
      onNext: () => next && setActiveKey(next),
      onPrevious: () => previous && setActiveKey(previous),
    };
    const base = { thread: threadLine(view), swipe };
    if (view.kind === "decide")
      body = <AgendaDecisionView key={view.key} row={view} raw={raw} {...base} />;
    else if (view.kind === "request") {
      const blockedTarget = agendaBlockedTarget(raw.blockedOn);
      body = (
        <AgendaRequestDetail
          key={view.key}
          row={view}
          eta={
            view.state === "in_progress" || view.state === "blocked"
              ? agendaEtaDisplay(raw.etaState)
              : null
          }
          blockedTarget={blockedTarget}
          now={now}
          asks={(raw.asks ?? []).map((ask) => ({
            at: ask.at,
            label: formatClock(ask.at, now),
            open: () =>
              openThread(
                EnvironmentId.make(view.environmentId),
                ask.quote.threadId,
                ask.quote.messageId,
              ),
          }))}
          onEta={() => {
            const quote = raw.etaState?.quote;
            if (quote) {
              openThread(EnvironmentId.make(view.environmentId), quote.threadId, quote.messageId);
            }
          }}
          onBlocked={(target) => {
            const ref = agendaTargetRef(target);
            if (ref) {
              openThread(EnvironmentId.make(view.environmentId), ref.threadId, ref.messageId);
            }
          }}
          onOpenThread={(threadId) => openThread(EnvironmentId.make(view.environmentId), threadId)}
          onOpenSource={(threadId, messageId) =>
            openThread(EnvironmentId.make(view.environmentId), threadId, messageId)
          }
          {...base}
        />
      );
    } else if (view.kind === "answer") {
      const answeringThread = view.message?.threadId ?? view.threadId;
      const answeringMessage = view.message?.messageId ?? null;
      body = (
        <AgendaAnswerDetail
          key={view.key}
          row={view}
          environmentId={view.environmentId}
          answerQuote={view.message}
          onOpenThread={() =>
            answeringThread &&
            openThread(EnvironmentId.make(view.environmentId), answeringThread, answeringMessage)
          }
          onFollowUp={(text) => {
            if (!answeringThread) return;
            void enqueueThreadOutboxMessage({
              environmentId: EnvironmentId.make(view.environmentId),
              threadId: ThreadId.make(answeringThread),
              messageId: MessageId.make(uuidv4()),
              commandId: CommandId.make(uuidv4()),
              text: `> ${view.subject}\n\n${text}`,
              attachments: [],
              dispatchMode: "queue",
              createdAt: new Date().toISOString(),
            });
          }}
          {...base}
        />
      );
    } else {
      const url = view.url;
      body = (
        <AgendaActDetail
          done={done}
          key={view.key}
          row={view}
          raw={raw}
          host={url && isWebUrl(url) ? new URL(url).host : null}
          onOpenHost={url && isWebUrl(url) ? () => void tryOpenExternalUrl(url) : null}
          {...base}
        />
      );
    }
  }

  const isAndroid = Platform.OS === "android";
  const titleText = position ? `${position.index} / ${position.total}` : gt`Agenda`;

  return (
    <View className="flex-1" style={{ backgroundColor: colors.bg }}>
      <AppBar
        title={titleText}
        titleContent={
          isAndroid ? (
            <View className="min-w-0 flex-row items-center gap-2">
              <Text textRole="title" numberOfLines={1} className="shrink-0 text-header-foreground">
                {titleText}
              </Text>
              <AgendaScopeSegments
                selected={list.scope}
                segments={list.segments}
                iconOnly
                onSelect={select}
              />
            </View>
          ) : undefined
        }
        onBack={isAndroid ? undefined : () => navigation.goBack()}
        menus={[
          {
            title: gt`More`,
            icon: "ellipsis",
            items: [
              {
                id: "previous",
                title: gt`Previous`,
                icon: "chevron.left",
                disabled: previous === null,
                onPress: () => previous && setActiveKey(previous),
              },
              {
                id: "next",
                title: gt`Next`,
                icon: "chevron.right",
                disabled: next === null,
                onPress: () => next && setActiveKey(next),
              },
              ...(!held && (view?.kind === "decide" || view?.kind === "act")
                ? [
                    {
                      id: "later",
                      title: deferred ? gt`Undo` : gt`Later`,
                      icon: "clock" as const,
                      onPress: goLater,
                    },
                  ]
                : []),
              {
                id: "list",
                title: gt`List`,
                icon: "list.bullet.indent",
                onPress: () => navigation.goBack(),
              },
            ],
          },
        ]}
      />
      {!isAndroid ? (
        <View className="px-4 pt-1 pb-0.5">
          <AgendaScopeSegments
            selected={list.scope}
            segments={list.segments}
            iconOnly={false}
            onSelect={select}
          />
        </View>
      ) : null}
      <KeyboardAvoidingView behavior="padding" className="flex-1">
        <View className="flex-1">{body}</View>
        {call.failure ? (
          <AgendaCallFailureRow
            failure={call.failure}
            pending={callView === "pending"}
            onAllow={() => void Linking.openSettings()}
            onRetry={() => agendaCall.retry(callHost)}
            onPickVoice={() => navigation.dispatch(StackActions.push("SettingsVoice"))}
            onEnd={() => agendaCall.driver.end()}
          />
        ) : callView === "typing" ? (
          <AgendaCallTypeRow
            value={typed}
            onChange={setTyped}
            onSend={() => {
              void agendaCall.driver.typed(typed);
              setTyped("");
            }}
            onClose={() => void agendaCall.driver.typedClosed()}
          />
        ) : callView !== "idle" ? (
          <AgendaCallRow
            call={call}
            levels={levels}
            onType={() => agendaCall.driver.type()}
            onPause={() =>
              call.phase === "paused" ? void agendaCall.driver.resume() : agendaCall.driver.pause()
            }
            onEnd={() => agendaCall.driver.end()}
          />
        ) : null}
        <View style={{ height: insets.bottom }} />
      </KeyboardAvoidingView>
    </View>
  );
}
