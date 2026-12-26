import { useAtomValue } from "@effect/atom-react";
import {
  agendaMenu,
  agendaEmptyState,
  agendaUnavailableHost,
  suggestionsTitle,
} from "@t3tools/client-runtime/state/agenda";
import {
  agendaSectionLabelsV3,
  type AgendaRowViewV3,
  type AgendaSectionV3,
} from "@t3tools/client-runtime/state/agenda-v3";
import {
  answerDismissTarget,
  answerRowDismiss,
  answerUndoSlot,
  type AnswerDismissState,
} from "@t3tools/client-runtime/state/agenda-answer-dismiss";
import { msg } from "gt-i18n";
import { Fragment, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { GestureRecognizerState, PanGestureRecognizer, Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { openAppLink } from "../../navigation/rootNavigation.ts";
import { selectSplitDetail, useSplitRole } from "../../navigation/splitView.ts";
import type { DetailRoutes } from "../../routes.ts";
import { readEnvironmentScope } from "../../state/server.ts";
import { workspaceConnections } from "../../state/threadList.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { SwipeActions } from "../../ui/SwipeActions.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useBottomInset } from "../../ui/bottomInsets.ts";
import { useTheme } from "../../ui/theme.ts";
import { formatAge } from "../zen/zenPresentation.ts";
import { zenReading } from "../zen/zenReading.ts";
import {
  BlockedChipView,
  EtaText,
  PromisedTag,
  ScopeSegments,
  ThreadChipView,
  TipBar,
  useTip,
} from "./AgendaParts.tsx";
import { CallRow, HeaderOrb, useAgendaOrb } from "./AgendaOrb.tsx";
import { agendaEtaDisplay, agendaTrackMarks } from "./agendaPresentation.ts";
import { firstVisibleKey, scrubIndex, trackPitch } from "./agendaGestures.ts";
import { useScreenSize } from "../thread/embedWidth.ts";
import { agendaUi } from "./agendaStore.ts";
import { PAGE, useAgendaList } from "./useAgenda.ts";
import { AgendaScan } from "./AgendaScan.tsx";
import { serverEnvironment } from "../../state/server.ts";
import { useAnswerDismiss } from "./useAnswerDismiss.ts";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

type RowDismiss = {
  readonly pending: boolean;
  readonly error: string | null;
  readonly onDismiss: () => void;
};

/** Opens a thread, or does nothing when its host does not let this client read it. */
export function useOpenThread() {
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const role = useSplitRole();
  return (target: {
    environmentId: AgendaRowViewV3["environmentId"];
    threadId: string;
    title: string;
  }) => {
    if (!readEnvironmentScope(target.environmentId, AuthOrchestrationReadScope)) return;
    selectSplitDetail<DetailRoutes, "Thread">(navigation, role, "Thread", {
      environmentId: target.environmentId,
      threadId: target.threadId as never,
      title: target.title,
      subtitle: "",
    });
  };
}

function RowView(props: {
  readonly row: AgendaRowViewV3;
  readonly project: string | null;
  readonly now: number;
  readonly raw: ReturnType<typeof useAgendaList>["raw"];
  readonly onOpen: () => void;
  readonly onTip: (text: string) => void;
  readonly dismiss?: RowDismiss | undefined;
}) {
  const m = useMessages();
  const theme = useTheme();
  const openThread = useOpenThread();
  const { dismiss } = props;
  const { row } = props;
  const age = formatAge(Math.max(0, Math.floor((props.now - Date.parse(row.at)) / 60000)), m);
  const request = row.kind === "request" ? row : null;
  const rawEta = request ? props.raw.get(row.key)?.etaState : undefined;
  const openRef = (target: { threadId: string | null; title: string | null }) => {
    if (target.threadId !== null)
      openThread({
        environmentId: row.environmentId,
        threadId: target.threadId,
        title: target.title ?? "",
      });
  };
  const body = (
    <View style={{ opacity: row.available ? 1 : 0.5 }}>
      <View layout={{ flexDirection: "row", alignItems: "flex-start" }}>
        <View
          layout={{ minHeight: 48, flex: 1, justifyContent: "center", paddingVertical: 8, gap: 2 }}
        >
          <Pressable
            onPress={() => {
              if (!row.available) return;
              if (row.kind === "answer" && row.message) {
                openThread({
                  environmentId: row.environmentId,
                  threadId: row.message.threadId,
                  title: row.title ?? "",
                });
              } else props.onOpen();
            }}
            onLongPress={() => props.onTip(row.subject)}
            layout={{ gap: 2 }}
          >
            <Text fontSize={15} fontWeight="semibold" color={theme.foreground} numberOfLines={1}>
              {row.subject}
            </Text>
            {row.kind === "answer" && row.questionText && (
              <Text fontSize={12} color={theme.muted} numberOfLines={1}>
                {row.questionText}
              </Text>
            )}
          </Pressable>
          <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <Pressable
              onPress={() => {
                if (!row.available) return;
                if (row.kind === "answer" && row.message) {
                  openThread({
                    environmentId: row.environmentId,
                    threadId: row.message.threadId,
                    title: row.title ?? "",
                  });
                } else props.onOpen();
              }}
              layout={{ flexShrink: 1 }}
            >
              <Text fontSize={12} color={theme.secondary} numberOfLines={1}>
                {[
                  props.project,
                  row.title &&
                  (!props.project ||
                    row.title.trim().toLowerCase() !== props.project.trim().toLowerCase())
                    ? row.title
                    : null,
                  age,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </Text>
            </Pressable>
            {request?.state === "in_progress" && (
              <EtaText
                eta={agendaEtaDisplay(rawEta)}
                {...(rawEta?.quote
                  ? {
                      onPress: () =>
                        openRef({ threadId: rawEta.quote!.threadId, title: request.title }),
                    }
                  : {})}
              />
            )}
            {request?.state === "blocked" && (
              <BlockedChipView
                blockedOn={request.blockedOn}
                onPress={() => {
                  const blocked = request.blockedOn;
                  openRef({
                    threadId: blocked?.ref ?? blocked?.quote?.threadId ?? null,
                    title: blocked?.label ?? null,
                  });
                }}
              />
            )}
            {request && !request.thread.startable && (
              <ThreadChipView
                chip={request.thread}
                onTip={props.onTip}
                onOpen={() =>
                  openRef({ threadId: request.thread.threadId, title: request.thread.name })
                }
              />
            )}
            {row.promised && <PromisedTag />}
          </View>
        </View>
        {dismiss && (
          <Pressable
            onPress={() => {
              if (!dismiss.pending) dismiss.onDismiss();
            }}
            onLongPress={() => props.onTip(m(msg("Dismiss")))}
            layout={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
          >
            {dismiss.pending ? (
              <ActivityIndicator layout={{ width: 18, height: 18 }} />
            ) : (
              <Icon name="xmark" size={16} color={theme.secondary} />
            )}
          </Pressable>
        )}
      </View>
      {dismiss?.error && (
        <View
          layout={{
            flexDirection: "row",
            flexWrap: "wrap",
            alignItems: "center",
            gap: 12,
            paddingBottom: 8,
          }}
        >
          <Text fontSize={13} color={theme.danger}>
            {dismiss.error}
          </Text>
          <Button label={m(msg("Retry"))} compact onPress={dismiss.onDismiss} />
        </View>
      )}
    </View>
  );
  if (!dismiss) return body;
  return (
    <SwipeActions
      actions={[
        {
          id: "dismiss",
          title: m(msg("Dismiss")),
          accessibilityLabel: m(msg("Dismiss")),
          systemImage: "xmark",
          tone: "secondary",
        },
      ]}
      resetKey={`${row.key}:${dismiss.pending}:${dismiss.error ?? ""}`}
      background={theme.screen}
      onAction={() => {
        if (!dismiss.pending) dismiss.onDismiss();
      }}
    >
      {body}
    </SwipeActions>
  );
}

/** Stands where a dismissed answer row was while its dismissal can still be taken back. */
function AnswerUndoRow(props: { readonly state: AnswerDismissState; readonly onUndo: () => void }) {
  const m = useMessages();
  const theme = useTheme();
  const { state } = props;
  const pending = state.phase === "undoing" || state.phase === "dismissing";
  const error = state.phase === "failed" ? state.error : null;
  return (
    <View
      layout={{
        minHeight: 56,
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        paddingVertical: 6,
      }}
    >
      <Icon name="text.bubble" size={18} color={theme.muted} />
      <View layout={{ flex: 1 }}>
        {error !== null && (
          <Text fontSize={13} color={theme.danger}>
            {error}
          </Text>
        )}
      </View>
      {pending ? (
        <ActivityIndicator layout={{ width: 20, height: 20 }} />
      ) : (
        <Button
          label={error === null ? m(msg("Undo")) : m(msg("Retry"))}
          icon={error === null ? "arrow.uturn.backward" : "arrow.clockwise"}
          compact
          onPress={props.onUndo}
        />
      )}
    </View>
  );
}

function SectionHead({ section }: { section: AgendaSectionV3 }) {
  const m = useMessages();
  const theme = useTheme();
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        paddingTop: 14,
        paddingBottom: 4,
      }}
    >
      <Text fontSize={13} fontWeight="medium" color={theme.secondary}>
        {m(agendaSectionLabelsV3[section.id])}
      </Text>
      <Text fontSize={12} color={theme.secondary}>{`${section.total}`}</Text>
    </View>
  );
}

export function AgendaScreen() {
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const current = (useRoute().params as DetailRoutes["Agenda"]) ?? null;
  const bottomInset = useBottomInset();
  const { tip, show } = useTip();
  const environments = useAtomValue(workspaceConnections.environmentsAtom);
  useSyncExternalStore(zenReading.subscribe, () => zenReading.snapshot().agendaHost);
  const menu = agendaMenu(m, zenReading, environments, () =>
    agendaUi.setQuery(agendaUi.get().query),
  );
  const { data, list, raw, order, scope, now, projectNames } = useAgendaList(
    current as ScopedThreadRef | null,
    menu.host,
  );
  const unavailableHost = agendaUnavailableHost(
    data.unavailable,
    list.scope,
    current?.environmentId,
  );
  const orb = useAgendaOrb();
  const [scanning, setScanning] = useState(false);
  const callHost = current?.environmentId ?? [...data.hosts.keys()][0] ?? null;
  const canScan = useAtomValue(serverEnvironment.agendaAssistantScanPermission(callHost));
  const open = (key: string) => navigation.push("AgendaItem", { key, current });
  const reviewKey = list.review.keys[0];
  const [offset, setOffset] = useState(0);
  const [scrubbed, setScrubbed] = useState<string | null>(null);
  const { height } = useScreenSize();
  const ticks = list.track.ticks;
  const answerDismiss = useAnswerDismiss();
  const answers = list.sections.find((section) => section.id === "answers")?.rows ?? [];
  const slot = answerUndoSlot(
    answerDismiss.state,
    answers.map((row) => row.key),
  );
  const shown = (section: AgendaSectionV3) =>
    section.total > 0 || (section.id === "answers" && slot !== null);
  const dismissOf = (row: AgendaRowViewV3) => {
    if (row.kind !== "answer") return undefined;
    const own = answerRowDismiss(answerDismiss.state, row.key);
    return {
      pending: own?.pending ?? false,
      error: own?.error ?? null,
      onDismiss: () => {
        const target = answerDismissTarget(answers, row.key);
        if (target) answerDismiss.dispatch({ type: "dismiss", target });
      },
    };
  };
  const undoRow = slot && (
    <AnswerUndoRow
      state={slot.state}
      onUndo={() =>
        answerDismiss.dispatch({ type: slot.state.phase === "failed" ? "retry" : "undo" })
      }
    />
  );
  const flat = list.sections.flatMap((section) =>
    shown(section)
      ? [
          { key: `head:${section.id}`, head: true },
          ...section.rows.map((row) => ({ key: row.key, head: false })),
        ]
      : [],
  );
  const marks = agendaTrackMarks(list.track, scrubbed ?? firstVisibleKey(flat, offset));
  const pitch = trackPitch(ticks.length, height - 260);
  // The finger rests on a tick first; the drag then moves from that tick.
  const anchorRef = useRef(0);
  const latestRef = useRef({ ticks, pitch, open });
  useEffect(() => {
    latestRef.current = { ticks, pitch, open };
  });
  const scrub = useMemo(() => {
    const pan = new PanGestureRecognizer();
    pan.minimumNumberOfTouches = 1;
    pan.maximumNumberOfTouches = 1;
    pan.onPan = (recognizer, view) => {
      const { ticks: keys, pitch: step, open: openItem } = latestRef.current;
      const index = scrubIndex(
        anchorRef.current,
        recognizer.translation(view).y,
        step,
        keys.length,
      );
      const key = index === null ? null : (keys[index] ?? null);
      switch (recognizer.state) {
        case GestureRecognizerState.Changed:
          setScrubbed(key);
          break;
        case GestureRecognizerState.Ended:
          setScrubbed(null);
          if (key !== null) openItem(key);
          break;
        case GestureRecognizerState.Cancelled:
        case GestureRecognizerState.Failed:
          setScrubbed(null);
          break;
      }
    };
    return [pan];
  }, []);
  const empty = order.length === 0 && slot === null;
  const emptyState = agendaEmptyState(data, list.scope, current?.environmentId);

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        title={{ text: m(msg("Agenda")), subtitle: menu.subtitle }}
        search={{ placeholder: m(msg("Search")), onChange: agendaUi.setQuery }}
        menu={{
          title: m(msg("More")),
          items: [
            {
              id: "suggestions",
              icon: "text.bubble",
              title: m(suggestionsTitle),
              onPress: () =>
                navigation.push("AgendaSuggestions", {
                  scope: scope === "all" ? "all" : "project",
                  current,
                  host: menu.host,
                }),
            },
            {
              id: "answered",
              icon: "checkmark.circle",
              title: m(msg("Answered")),
              disabled: callHost === null,
              onPress: () => {
                if (callHost !== null)
                  navigation.push("AgendaAnswered", { environmentId: callHost });
              },
            },
            {
              id: "scan",
              icon: "arrow.clockwise",
              title: m(msg("Scan sessions")),
              disabled: callHost === null || !canScan || scanning,
              onPress: () => setScanning(true),
            },
            ...menu.items,
          ],
        }}
      />
      {scanning && callHost !== null && (
        <AgendaScan environmentId={callHost} onClose={() => setScanning(false)} />
      )}
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 8 }}>
        <HeaderOrb
          host={current?.environmentId ?? [...data.hosts.keys()][0] ?? null}
          onTip={show}
        />
        <ScopeSegments
          current={current}
          selected={scope}
          iconOnly={false}
          onSelect={agendaUi.setScope}
          onTip={show}
        />
      </View>
      {list.backlog.shown && (
        <View layout={{ paddingHorizontal: 16, paddingVertical: 6 }}>
          <Text fontSize={13} color={theme.secondary}>
            {m(msg`${{ count: list.backlog.count }} messages not read yet`)}
          </Text>
        </View>
      )}
      <View layout={{ flex: 1, flexDirection: "row" }}>
        {marks.length > 0 && (
          <View
            gestureRecognizers={scrub}
            layout={{ width: 28, paddingVertical: 8, paddingLeft: 8 }}
          >
            {marks.map((mark) =>
              mark.kind === "tick" ? (
                <Pressable
                  key={mark.key}
                  onPress={() => open(mark.key)}
                  onPressStart={() => {
                    anchorRef.current = Math.max(0, ticks.indexOf(mark.key));
                  }}
                  layout={{ height: pitch, justifyContent: "center" }}
                >
                  <View
                    layout={{ height: 2, width: mark.lit ? 10 : 6 }}
                    style={{
                      background: mark.lit ? theme.warningForeground : theme.muted,
                      cornerRadius: 1,
                    }}
                  />
                </Pressable>
              ) : (
                <View
                  key={mark.section}
                  layout={{ height: pitch * 3, width: 6 }}
                  style={{ background: theme.subtleStrong, cornerRadius: 2 }}
                />
              ),
            )}
          </View>
        )}
        <View layout={{ flex: 1 }}>
          <ScrollPage paddingBottom={bottomInset + 96} paddingHorizontal={12} onScroll={setOffset}>
            {unavailableHost && (
              <Pressable
                onPress={() => openAppLink({ kind: "settings", screen: { name: "Environments" } })}
                layout={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 8,
                  paddingHorizontal: 12,
                  paddingVertical: 8,
                  marginTop: 6,
                  marginBottom: 4,
                  borderWidth: 1,
                }}
                style={{
                  background: theme.card,
                  borderColor: theme.border,
                  cornerRadius: 12,
                }}
              >
                <Icon name="wifi.slash" size={16} color={theme.warningForeground} />
                <Text fontSize={13} color={theme.foreground} numberOfLines={1} layout={{ flex: 1 }}>
                  {m(msg`Unavailable: ${{ host: unavailableHost }}`)}
                </Text>
                <Icon name="chevron.right" size={14} color={theme.muted} />
              </Pressable>
            )}
            {empty && (
              <View layout={{ alignItems: "center", paddingTop: 64 }}>
                {emptyState === "loading" ? (
                  <ActivityIndicator />
                ) : emptyState === "nothing" && menu.known ? (
                  <>
                    <Icon name="checkmark.circle" size={40} color={theme.muted} />
                    <Text color={theme.muted} layout={{ marginTop: 8 }}>
                      {m(msg("Nothing needs you"))}
                    </Text>
                  </>
                ) : (
                  <Text color={theme.secondary}>{m(msg("Unavailable"))}</Text>
                )}
              </View>
            )}
            {list.sections.filter(shown).map((section) => (
              <View key={section.id}>
                <SectionHead section={section} />
                {section.id === "answers" && slot?.after === null && undoRow}
                {section.rows.map((row) => (
                  <Fragment key={row.key}>
                    <RowView
                      row={row}
                      raw={raw}
                      now={now}
                      project={
                        scope === "all" && row.projectId
                          ? (projectNames.get(JSON.stringify([row.environmentId, row.projectId])) ??
                            null)
                          : null
                      }
                      onTip={show}
                      onOpen={() => open(row.key)}
                      dismiss={section.id === "answers" ? dismissOf(row) : undefined}
                    />
                    {section.id === "answers" && slot?.after === row.key && undoRow}
                  </Fragment>
                ))}
                {section.more > 0 && (
                  <Pressable
                    onPress={() => agendaUi.loadMore(section.id, PAGE)}
                    layout={{ minHeight: 48, justifyContent: "center" }}
                  >
                    <Text fontSize={14} color={theme.primaryText}>
                      {m(msg`${{ count: section.more }} more`)}
                    </Text>
                  </Pressable>
                )}
              </View>
            ))}
          </ScrollPage>
        </View>
      </View>
      {reviewKey !== undefined && (
        <View
          layout={{
            position: "absolute",
            right: 16,
            bottom: bottomInset + (orb.kind === "idle" ? 16 : 104),
          }}
        >
          <Button
            label={m(msg`Review ${{ count: list.review.count }}`)}
            tone="primary"
            onPress={() => open(reviewKey)}
          />
        </View>
      )}
      <View layout={{ position: "absolute", left: 0, right: 0, bottom: 0 }}>
        <CallRow subject={null} onTip={show} />
      </View>
      <TipBar tip={tip} bottom={bottomInset + 24} />
    </View>
  );
}
