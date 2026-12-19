import { useAtomValue } from "@effect/atom-react";
import {
  agendaMenu,
  agendaRowSource,
  agendaScopeStatus,
  suggestionsTitle,
  type AgendaHostState,
  type AgendaRowSource,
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
import { AuthOrchestrationReadScope, type ScopedThreadRef } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { Fragment, useEffect, useState, useSyncExternalStore } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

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
import { useSafeArea } from "../../ui/safeArea.ts";
import { useTheme } from "../../ui/theme.ts";
import { formatAge } from "../zen/zenPresentation.ts";
import { zenReading } from "../zen/zenReading.ts";
import {
  BlockedChipView,
  EtaText,
  PromisedTag,
  ScopeSegments,
  SourceChip,
  ThreadChipView,
  TipBar,
  useTip,
} from "./AgendaParts.tsx";
import { CallRow, HeaderOrb } from "./AgendaOrb.tsx";
import { agendaEtaDisplay } from "./agendaPresentation.ts";
import { agendaUi } from "./agendaStore.ts";
import { PAGE, useAgendaList } from "./useAgenda.ts";
import { AgendaScan } from "./AgendaScan.tsx";
import { serverEnvironment } from "../../state/server.ts";
import { useAnswerDismiss } from "./useAnswerDismiss.ts";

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
  readonly source: AgendaRowSource | null;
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
              onLongPress={props.source ? () => props.onTip(props.source!.full) : undefined}
              layout={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 1 }}
            >
              {props.source && <SourceChip source={props.source} />}
              {row.title &&
                (!props.source?.project ||
                  row.title.trim().toLowerCase() !== props.source.project.trim().toLowerCase()) && (
                  <Text
                    fontSize={12}
                    color={theme.secondary}
                    numberOfLines={1}
                    layout={{ flexShrink: 1 }}
                  >
                    {row.title}
                  </Text>
                )}
              <Text fontSize={12} color={theme.secondary} layout={{ flexShrink: 0 }}>
                {age}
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
  const insets = useSafeArea("bottom");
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
  const scopeStatus = agendaScopeStatus(data, list.scope, current?.environmentId, menu.host);
  const { unavailableHost, known, loading } = scopeStatus;
  const [scanning, setScanning] = useState(false);
  const callHost = current?.environmentId ?? [...data.hosts.keys()][0] ?? null;
  const canScan = useAtomValue(serverEnvironment.agendaAssistantScanPermission(callHost));
  const open = (key: string) => navigation.push("AgendaItem", { key, current });
  const reviewKey = list.review.keys[0];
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
  const empty = order.length === 0 && slot === null;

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
      {reviewKey !== undefined && (
        <View>
          <View layout={{ alignItems: "center", paddingVertical: 6 }}>
            <Button
              label={m(msg`Review ${{ count: list.review.count }}`)}
              tone="primary"
              onPress={() => open(reviewKey)}
            />
          </View>
          <View layout={{ height: 1 }} style={{ background: theme.border }} />
        </View>
      )}
      <View layout={{ flex: 1, flexDirection: "row" }}>
        <View layout={{ flex: 1 }}>
          <ScrollPage paddingBottom={insets.bottom + 96} paddingHorizontal={12}>
            {loading ? (
              <HostStatusStrip
                hosts={scopeStatus.hosts}
                onOpen={() => openAppLink({ kind: "settings", screen: { name: "Environments" } })}
              />
            ) : (
              unavailableHost && (
                <Pressable
                  onPress={() =>
                    openAppLink({ kind: "settings", screen: { name: "Environments" } })
                  }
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
                  <Text
                    fontSize={13}
                    color={theme.foreground}
                    numberOfLines={1}
                    layout={{ flex: 1 }}
                  >
                    {m(msg`Unavailable: ${{ host: unavailableHost }}`)}
                  </Text>
                  <Icon name="chevron.right" size={14} color={theme.muted} />
                </Pressable>
              )
            )}
            {empty && !loading && (
              <View layout={{ alignItems: "center", paddingTop: 64 }}>
                {known && menu.known ? (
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
                      source={
                        scope === "all"
                          ? agendaRowSource(
                              row.host,
                              row.projectId
                                ? (projectNames.get(
                                    JSON.stringify([row.environmentId, row.projectId]),
                                  ) ?? null)
                                : null,
                            )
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
            {loading && <PlaceholderRows count={empty ? 4 : 2} />}
          </ScrollPage>
        </View>
      </View>
      <View layout={{ position: "absolute", left: 0, right: 0, bottom: 0 }}>
        <CallRow subject={null} onTip={show} />
      </View>
      <TipBar tip={tip} bottom={insets.bottom + 24} />
    </View>
  );
}

/** Per-host loading strip shown under the header while any host the scope reads has not answered yet. */
function HostStatusStrip(props: {
  readonly hosts: readonly AgendaHostState[];
  readonly onOpen: () => void;
}) {
  const theme = useTheme();
  const [tickNow, setTickNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setTickNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return (
    <Pressable
      onPress={props.onOpen}
      layout={{
        flexDirection: "row",
        flexWrap: "wrap",
        alignItems: "center",
        gap: 10,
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
      {props.hosts.map((entry) => {
        const seconds = Math.max(0, Math.floor((tickNow - entry.since) / 1000));
        if (entry.status === "answered") {
          return (
            <View
              key={entry.environmentId}
              layout={{ flexDirection: "row", alignItems: "center", gap: 4 }}
            >
              <Icon name="checkmark" size={13} color={theme.muted} />
              <Text fontSize={12} color={theme.muted}>
                {`${entry.host} ${entry.count}`}
              </Text>
            </View>
          );
        }
        if (entry.status === "loading") {
          return (
            <View
              key={entry.environmentId}
              layout={{ flexDirection: "row", alignItems: "center", gap: 4 }}
            >
              <Icon name="hourglass" size={13} color={theme.foreground} />
              <Text fontSize={12} color={theme.foreground}>
                {`${entry.host} ${seconds}s`}
              </Text>
            </View>
          );
        }
        if (entry.status === "connecting") {
          return (
            <View
              key={entry.environmentId}
              layout={{ flexDirection: "row", alignItems: "center", gap: 4 }}
            >
              <Icon name="powerplug" size={13} color={theme.foreground} />
              <Text fontSize={12} color={theme.foreground}>
                {`${entry.host} ${seconds}s`}
              </Text>
            </View>
          );
        }
        return (
          <View
            key={entry.environmentId}
            layout={{ flexDirection: "row", alignItems: "center", gap: 4 }}
          >
            <Icon name="wifi.slash" size={13} color={theme.warningForeground} />
            <Text fontSize={12} color={theme.muted}>
              {entry.host}
            </Text>
          </View>
        );
      })}
    </Pressable>
  );
}

const PLACEHOLDER_TITLE = [220, 170, 195] as const;
const PLACEHOLDER_SUB = [90, 72, 110] as const;

/** Still placeholder rows (no shimmer) holding space for hosts that have not answered yet. */
function PlaceholderRows(props: { readonly count: number }) {
  const theme = useTheme();
  return (
    <View>
      {Array.from({ length: props.count }, (_, i) => (
        <View key={i}>
          <View
            layout={{
              minHeight: 48,
              justifyContent: "center",
              gap: 6,
              paddingVertical: 10,
            }}
          >
            <View
              layout={{ height: 10, width: PLACEHOLDER_TITLE[i % PLACEHOLDER_TITLE.length] }}
              style={{ background: theme.subtle, cornerRadius: 4 }}
            />
            <View
              layout={{ height: 8, width: PLACEHOLDER_SUB[i % PLACEHOLDER_SUB.length] }}
              style={{ background: theme.subtle, cornerRadius: 4 }}
            />
          </View>
          <View layout={{ height: 1 }} style={{ background: theme.border }} />
        </View>
      ))}
    </View>
  );
}
