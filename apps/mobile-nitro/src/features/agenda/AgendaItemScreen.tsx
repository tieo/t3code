import { agendaRowSource } from "@t3tools/client-runtime/state/agenda";
import {
  AGENDA_LINE_LABEL,
  AGENDA_LINE_TONE,
  type AgendaLineTone,
  agendaFirstOpenQuestion,
  agendaStageOf,
  type AgendaStageView,
} from "@t3tools/client-runtime/state/agenda-v3";
import type {
  AgendaMockV3,
  AgendaAnswerView,
  AgendaDecideView,
  AgendaRequestView,
  AgendaRowViewV3,
} from "@t3tools/client-runtime/state/agenda-v3";
import { isWebUrl, type ScopedThreadRef } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { useEffect, useEffectEvent, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import {
  GestureRecognizerState,
  PanGestureRecognizer,
  Text,
  View,
  type ViewProps,
} from "nitro-ui-renderer";
import { useAtomValue } from "@effect/atom-react";

import { useFormattingLocale, useMessages } from "../../i18n/messages.ts";
import { sendMessage } from "../../state/threads.ts";
import { openUrl } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { Button } from "../../ui/Button.tsx";
import { ComposerEditor } from "../../ui/ComposerEditor.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";
import { useTheme } from "../../ui/theme.ts";
import { formatAge } from "../zen/zenPresentation.ts";
import { zenReading } from "../zen/zenReading.ts";
import { MockFrame, StageStrip } from "./AgendaMock.tsx";
import { DecisionDock } from "./AgendaDock.tsx";
import { CallRow } from "./AgendaOrb.tsx";
import {
  BlockedChipView,
  EtaText,
  ScopeSegments,
  SourceChip,
  StartThreadButton,
  ThreadChipView,
  TipBar,
  useTip,
  PromisedTag,
} from "./AgendaParts.tsx";
import { useOpenThread } from "./AgendaScreen.tsx";
import { agendaEtaDisplay, LINE_ICON } from "./agendaPresentation.ts";
import { agendaUi } from "./agendaStore.ts";
import { type StageZoom, clampZoom, neighbourIndex, stageOrder, toggleFit } from "./agendaStage.ts";
import { itemSwipe } from "./agendaGestures.ts";
import { lastChatLines } from "./agendaChat.ts";
import { environmentThreadDetails } from "../../state/threads.ts";
import {
  answerTextState,
  clearThreadStart,
  loadAnswerText,
  mockRetryState,
  retriedMock,
  retryDecisionMock,
  startRequestThread,
  threadStartState,
  useAgendaActions,
} from "./agendaServerActions.ts";
import { useActionDone } from "./useAnswerDismiss.ts";
import { useAgendaList } from "./useAgenda.ts";

const STAGE_FIT = 64;

/** The mock a retry answered, else the one the row carries. */
function retried(
  environmentId: AgendaStageView["environmentId"],
  itemId: string,
  option: AgendaStageView["options"][number],
): AgendaMockV3 {
  const found = retriedMock(environmentId, itemId, option.id);
  if (!found) return option.mock;
  if ("missing" in found) return { state: "missing", reason: found.reason, retry: true };
  return {
    state: "ready",
    attachmentId: found.attachmentId,
    title: found.title,
    bytes: found.bytes,
  };
}

/** A decision: its questions in order, the first open one on the stage. */
function DecisionBody(props: {
  readonly view: AgendaDecideView;
  readonly context: string | null;
  readonly now: number;
  readonly onAnswered: () => void;
  readonly onTip: (text: string) => void;
  readonly swipe: ViewProps["gestureRecognizers"];
}) {
  const theme = useTheme();
  const [chosen, setChosen] = useState<string | null>(null);
  const { view } = props;
  const focus =
    view.questions.find((question) => question.id === chosen) ?? agendaFirstOpenQuestion(view);
  const stage = agendaStageOf(view, focus);
  return (
    <View layout={{ flex: 1 }}>
      {view.questions.length > 1 && (
        <View
          gestureRecognizers={props.swipe}
          layout={{ flexDirection: "row", flexWrap: "wrap", gap: 8, paddingHorizontal: 16 }}
        >
          {view.questions.map((question) => {
            const selected = question.id === focus.id;
            return (
              <Pressable
                key={question.id}
                onPress={() => setChosen(question.id)}
                layout={{
                  minHeight: 48,
                  minWidth: 48,
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: 4,
                }}
              >
                <Text
                  fontSize={15}
                  fontWeight={selected ? "semibold" : "regular"}
                  color={selected ? theme.foreground : theme.secondary}
                >
                  {String(question.number)}
                </Text>
                {question.state !== "open" && (
                  <Icon name="checkmark" size={14} color={theme.secondary} />
                )}
                {question.partial && (
                  <Icon name="quote.opening" size={14} color={theme.secondary} />
                )}
              </Pressable>
            );
          })}
        </View>
      )}
      <QuestionBody
        key={stage.flowKey}
        view={stage}
        context={props.context}
        now={props.now}
        onAnswered={props.onAnswered}
        onTip={props.onTip}
        swipe={props.swipe}
      />
    </View>
  );
}

function QuestionBody(props: {
  readonly view: AgendaStageView;
  readonly context: string | null;
  readonly now: number;
  readonly onAnswered: () => void;
  readonly onTip: (text: string) => void;
  readonly swipe: ViewProps["gestureRecognizers"];
}) {
  const m = useMessages();
  const theme = useTheme();
  const openThread = useOpenThread();
  const { view } = props;
  useAgendaActions();
  const [chatFront, setChatFront] = useState(false);
  const [pickCommand, setPickCommand] = useState<{
    readonly id: string;
    readonly n: number;
  } | null>(null);
  const chatItems = useAtomValue(
    environmentThreadDetails.visibleTurnItemsAtom({
      environmentId: view.environmentId,
      threadId: (view.threadId ?? "") as never,
    }),
  );
  const chat = lastChatLines(chatItems.map((entry) => entry.item));
  const ordered = stageOrder(view.options);
  const [shown, setShown] = useState<string | null>(null);
  const [zoom, setZoom] = useState<StageZoom>({ percent: STAGE_FIT, fit: true });
  const [full, setFull] = useState(false);
  const [keyboard, setKeyboard] = useState(false);
  const [folded, setFolded] = useState(true);
  const [picked, setPicked] = useState<string | null>(null);
  const option = ordered.find((o) => o.id === shown) ?? ordered[0];
  const stageOptions = ordered.some((o) => o.mock.state !== "none");
  const age = formatAge(Math.max(0, Math.floor((props.now - Date.parse(view.at)) / 60000)), m);

  const stage = option && (
    <View layout={{ flex: 1 }} style={{ background: theme.card }}>
      <View layout={{ flex: 1 }}>
        <MockFrame
          key={option.id}
          environmentId={view.environmentId}
          mock={retried(view.environmentId, view.id, option)}
          percent={zoom.percent}
          retrying={mockRetryState(view.environmentId, view.id, option.id).phase === "pending"}
          onRetry={() => {
            const state = mockRetryState(view.environmentId, view.id, option.id);
            retryDecisionMock(
              view.environmentId,
              view.id,
              view.questionId,
              option.id,
              state.phase === "failed",
            );
          }}
          onZoom={(percent) => setZoom({ percent: clampZoom(percent), fit: false })}
          onEdge={(direction) => {
            // A neighbour's mock shows; reaching it never picks it.
            const at = ordered.findIndex((o) => o.id === option.id);
            setShown(ordered[neighbourIndex(at, ordered.length, direction)]?.id ?? option.id);
          }}
        />
      </View>
      <StageStrip
        label={option.label}
        picked={picked === option.id}
        percent={zoom.percent}
        onPick={() => setPickCommand({ id: option.id, n: (pickCommand?.n ?? 0) + 1 })}
        onZoom={(percent) => setZoom({ percent: clampZoom(percent), fit: false })}
        onFit={() => setZoom((z) => toggleFit(z, STAGE_FIT, 100))}
        onFullScreen={() => setFull(true)}
        onTip={props.onTip}
      />
    </View>
  );

  return (
    <View layout={{ flex: 1 }}>
      <View
        gestureRecognizers={props.swipe}
        layout={{ paddingHorizontal: 16, paddingTop: 6, paddingBottom: 8, gap: 6 }}
      >
        <Text
          fontSize={18}
          fontWeight="semibold"
          color={theme.foreground}
          numberOfLines={keyboard ? 2 : 4}
        >
          {view.subject}
        </Text>
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
          {view.threadId !== null && (
            <Pressable
              onPress={() =>
                openThread({
                  environmentId: view.environmentId,
                  threadId: view.threadId!,
                  title: view.title ?? "",
                })
              }
              layout={{ minHeight: 48, flexDirection: "row", alignItems: "center", gap: 6 }}
            >
              <Icon name="bubble.left" size={14} color={theme.primaryText} />
              <Text fontSize={13} color={theme.primaryText} numberOfLines={1}>
                {view.title ?? ""}
              </Text>
            </Pressable>
          )}
          <Text fontSize={12} color={theme.secondary}>
            {age}
          </Text>
          {view.promised && <PromisedTag />}
          {view.threadId !== null && (
            <Pressable
              onPress={() => setChatFront(!chatFront)}
              onLongPress={() => props.onTip(m(msg("Chat")))}
              layout={{ minHeight: 48, flexDirection: "row", alignItems: "center", gap: 6 }}
            >
              <Icon
                name="bubble.left.and.bubble.right"
                size={16}
                color={chatFront ? theme.primaryText : theme.secondary}
              />
              <Text fontSize={12} color={theme.secondary}>{`${chat.length}`}</Text>
            </Pressable>
          )}
        </View>
        {view.partial && view.answer && (
          <Pressable
            onPress={() =>
              view.answer?.quote &&
              openThread({
                environmentId: view.environmentId,
                threadId: view.answer.quote.threadId,
                title: view.title ?? "",
              })
            }
            layout={{ minHeight: 48, flexDirection: "row", alignItems: "center", gap: 8 }}
          >
            <Icon name="quote.opening" size={14} color={theme.primaryText} />
            <View layout={{ flex: 1 }}>
              <Text fontSize={13} color={theme.primaryText}>
                {view.answer.elsewhere
                  ? m(msg("Partly answered in another thread"))
                  : m(msg("Partly answered"))}
              </Text>
              {ordered.find((o) => o.id === view.answer?.optionId) && (
                <Text fontSize={13} color={theme.secondary}>
                  {ordered.find((o) => o.id === view.answer?.optionId)?.label ?? ""}
                </Text>
              )}
            </View>
          </Pressable>
        )}
        {props.context && (
          <Pressable
            onPress={() => setFolded(!folded)}
            layout={{ minHeight: 48, justifyContent: "center" }}
          >
            <Text fontSize={13} color={theme.secondary} {...(folded ? { numberOfLines: 2 } : {})}>
              {props.context}
            </Text>
          </Pressable>
        )}
      </View>
      {chatFront && (
        <>
          {option && (
            <Pressable
              onPress={() => setChatFront(false)}
              layout={{
                minHeight: 56,
                flexDirection: "row",
                alignItems: "center",
                gap: 10,
                paddingHorizontal: 16,
              }}
              style={{ background: theme.card }}
            >
              <Icon name="signpost.right" size={16} color={theme.secondary} />
              <Text fontSize={14} color={theme.foreground} numberOfLines={1} layout={{ flex: 1 }}>
                {`${option.label} · ${ordered.length}`}
              </Text>
              <Icon name="chevron.up" size={16} color={theme.secondary} />
            </Pressable>
          )}
          <View layout={{ flex: 1 }}>
            <ScrollPage paddingHorizontal={16} paddingBottom={8} gap={8}>
              {chat.map((line) => (
                <View
                  key={line.id}
                  layout={{
                    padding: 10,
                    alignSelf: line.role === "user" ? "flex-end" : "flex-start",
                    maxWidth: "88%",
                  }}
                  style={{
                    background: line.role === "user" ? theme.userBubble : theme.card,
                    cornerRadius: 14,
                  }}
                >
                  <Text
                    fontSize={14}
                    color={line.role === "user" ? theme.userBubbleForeground : theme.foreground}
                  >
                    {line.text}
                  </Text>
                </View>
              ))}
            </ScrollPage>
          </View>
        </>
      )}
      {!chatFront && stageOptions && !keyboard && stage}
      {!chatFront && !stageOptions && <View layout={{ flex: 1 }} />}
      {view.answerable ? (
        <DecisionDock
          view={view}
          pickCommand={pickCommand}
          onPick={(id) => {
            setPicked(id);
            if (id !== null) setShown(id);
          }}
          onAnswered={props.onAnswered}
          onFocusChange={setKeyboard}
        />
      ) : (
        <View layout={{ padding: 16 }}>
          <Text fontSize={13} color={theme.secondary}>
            {m(msg("Unavailable"))}
          </Text>
        </View>
      )}
      {full && stage && (
        <View
          layout={{ position: "absolute", left: 0, right: 0, top: 0, bottom: 0 }}
          style={{ background: theme.screen }}
        >
          {stage}
          <Pressable
            onPress={() => setFull(false)}
            onLongPress={() => props.onTip(m(msg("Close")))}
            layout={{
              position: "absolute",
              right: 8,
              top: 8,
              width: 48,
              height: 48,
              alignItems: "center",
              justifyContent: "center",
            }}
            style={{ background: theme.card, cornerRadius: 24 }}
          >
            <Icon name="xmark" size={18} color={theme.foreground} />
          </Pressable>
        </View>
      )}
    </View>
  );
}

function RequestBody(props: {
  readonly view: AgendaRequestView;
  readonly rawEta: Parameters<typeof agendaEtaDisplay>[0];
  readonly asks: ReadonlyArray<{ readonly at: string; readonly threadId: string }>;
  readonly swipe: ViewProps["gestureRecognizers"];
}) {
  const m = useMessages();
  const locale = useFormattingLocale();
  const theme = useTheme();
  const openThread = useOpenThread();
  const insets = useSafeArea("bottom");
  const { view } = props;
  const { tip, show } = useTip();
  useAgendaActions();
  const [linesOpen, setLinesOpen] = useState(false);
  const start = threadStartState(view.environmentId, view.id);
  const opened = useRef(false);
  const open = (threadId: string | null, title: string) => {
    if (threadId !== null) openThread({ environmentId: view.environmentId, threadId, title });
  };
  // The new thread opens once its start answers; the row then shows it through its owner thread.
  const openStarted = useEffectEvent((threadId: string | null) => {
    clearThreadStart(view.environmentId, view.id);
    open(threadId, view.title ?? "");
  });
  useEffect(() => {
    if (start.phase !== "done" || opened.current) return;
    opened.current = true;
    openStarted(start.result);
  }, [start]);
  return (
    <ScrollPage paddingHorizontal={16} paddingBottom={insets.bottom + 24} gap={10}>
      <View gestureRecognizers={props.swipe}>
        <Text fontSize={18} fontWeight="semibold" color={theme.foreground}>
          {view.subject}
        </Text>
      </View>
      {view.promised && <PromisedTag />}
      <View layout={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 12 }}>
        <ThreadChipView
          chip={view.thread}
          onTip={show}
          onOpen={() => open(view.thread.threadId, view.thread.name ?? "")}
        />
        {view.state === "in_progress" && (
          <EtaText
            eta={agendaEtaDisplay(props.rawEta)}
            {...(props.rawEta?.quote
              ? { onPress: () => open(props.rawEta!.quote!.threadId, view.title ?? "") }
              : {})}
          />
        )}
        {view.state === "blocked" && (
          <BlockedChipView
            blockedOn={view.blockedOn}
            onPress={() =>
              open(
                view.blockedOn?.ref ?? view.blockedOn?.quote?.threadId ?? null,
                view.blockedOn?.label ?? "",
              )
            }
          />
        )}
      </View>
      {view.thread.startable && start.phase === "failed" && (
        <Pressable
          onPress={() => {
            opened.current = false;
            startRequestThread(view.environmentId, view.id, true);
          }}
          layout={{ minHeight: 48, flexDirection: "row", alignItems: "center", gap: 8 }}
        >
          <Icon name="exclamationmark.triangle" size={16} color={theme.warningForeground} />
          <Text fontSize={13} color={theme.warningForeground} layout={{ flex: 1 }}>
            {start.reason}
          </Text>
          <Text fontSize={13} color={theme.primaryText}>
            {m(msg("Retry"))}
          </Text>
        </Pressable>
      )}
      {view.lines.length > 0 && (
        <View>
          <Pressable
            onPress={() => setLinesOpen(!linesOpen)}
            layout={{ minHeight: 48, flexDirection: "row", alignItems: "center", gap: 3 }}
          >
            {view.lines.map((line) => (
              <View
                key={line.id}
                layout={{ flex: 1, height: 6 }}
                style={{
                  background: lineColor(theme, AGENDA_LINE_TONE[line.status]),
                  cornerRadius: 3,
                }}
              />
            ))}
          </Pressable>
          {linesOpen &&
            view.lines.map((line) => (
              <Pressable
                key={line.id}
                onPress={() => line.source && open(line.source.threadId, view.title ?? "")}
                layout={{ minHeight: 48, flexDirection: "row", alignItems: "center", gap: 8 }}
              >
                <Icon
                  name={LINE_ICON[line.status]}
                  size={16}
                  color={lineColor(theme, AGENDA_LINE_TONE[line.status])}
                />
                <View layout={{ flex: 1 }}>
                  <Text fontSize={14} color={theme.foreground}>
                    {line.quote}
                  </Text>
                  <Text fontSize={12} color={theme.secondary}>
                    {m(AGENDA_LINE_LABEL[line.status])}
                  </Text>
                </View>
              </Pressable>
            ))}
        </View>
      )}
      {view.reopened > 0 && (
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Icon name="arrow.uturn.backward" size={14} color={theme.warningForeground} />
          <Text fontSize={13} color={theme.warningForeground}>{`${view.reopened}`}</Text>
        </View>
      )}
      {props.asks.length > 0 && (
        <View layout={{ gap: 2 }}>
          <Text fontSize={13} color={theme.muted}>
            {m(msg("History"))}
          </Text>
          {props.asks.map((ask) => (
            <Pressable
              key={ask.at}
              onPress={() => open(ask.threadId, view.title ?? "")}
              layout={{ minHeight: 48, flexDirection: "row", alignItems: "center", gap: 8 }}
            >
              <Icon name="quote.opening" size={14} color={theme.muted} />
              <Text fontSize={13} color={theme.foreground}>
                {new Date(ask.at).toLocaleString(locale)}
              </Text>
            </Pressable>
          ))}
        </View>
      )}
      {view.thread.startable && (
        <StartThreadButton
          pending={start.phase === "pending"}
          onStart={() => {
            opened.current = false;
            startRequestThread(view.environmentId, view.id);
          }}
        />
      )}
      <TipBar tip={tip} bottom={8} />
    </ScrollPage>
  );
}

function AnswerText({ view }: { view: AgendaAnswerView }) {
  const m = useMessages();
  const theme = useTheme();
  useAgendaActions();
  const message = view.message;
  const environmentId = view.environmentId;
  useEffect(() => {
    if (message) loadAnswerText(environmentId, message.threadId, message.messageId);
  }, [environmentId, message]);
  if (!message) return null;
  const { state, text } = answerTextState(environmentId, message.threadId, message.messageId);
  if (text) {
    return (
      <View layout={{ gap: 6 }}>
        <Text fontSize={15} color={theme.foreground}>
          {text.text}
        </Text>
        {text.truncated && (
          <Text fontSize={12} color={theme.secondary}>
            {"…"}
          </Text>
        )}
      </View>
    );
  }
  if (state.phase === "failed") {
    return (
      <Pressable
        onPress={() => loadAnswerText(environmentId, message.threadId, message.messageId, true)}
        layout={{ minHeight: 48, flexDirection: "row", alignItems: "center", gap: 8 }}
      >
        <Icon name="exclamationmark.triangle" size={16} color={theme.warningForeground} />
        <Text fontSize={13} color={theme.warningForeground} layout={{ flex: 1 }}>
          {state.reason}
        </Text>
        <Text fontSize={13} color={theme.primaryText}>
          {m(msg("Retry"))}
        </Text>
      </Pressable>
    );
  }
  return <ActivityIndicator />;
}

function FollowUp(props: { readonly view: AgendaAnswerView }) {
  const m = useMessages();
  const theme = useTheme();
  const insets = useSafeArea("bottom");
  const text = useRef("");
  const [failure, setFailure] = useState<string | null>(null);
  const [sent, setSent] = useState(false);
  const submit = async () => {
    const body = text.current.trim();
    if (!body || props.view.threadId === null) return;
    const result = await sendMessage({
      environmentId: props.view.environmentId,
      threadId: props.view.threadId as never,
      text: body,
    });
    if (result !== null && result._tag !== "Failure") setSent(true);
    else setFailure(m(msg("The message did not reach the thread")));
  };
  return (
    <View
      layout={{
        marginLeft: 12,
        marginRight: 12,
        marginTop: 12,
        marginBottom: 12 + insets.bottom,
        paddingLeft: 14,
        minHeight: 56,
        flexDirection: "row",
        alignItems: "center",
      }}
      style={{ background: theme.card, cornerRadius: 20 }}
    >
      <ComposerEditor
        textColor={theme.foreground}
        placeholderColor={theme.muted}
        fontSize={16}
        lineHeight={21}
        contentInsetVertical={10}
        editable={!sent}
        scrollEnabled
        enterBehavior="send"
        submitTitle={m(msg("Send"))}
        alternateSubmitTitle={m(msg("Send"))}
        textPasteThresholdBytes={0}
        maxInputChars={4000}
        onChange={({ text: next }) => {
          text.current = next;
          setFailure(null);
        }}
        onSelectionChange={() => {}}
        onSubmit={() => void submit()}
        layout={{ flex: 1, minHeight: 48, maxHeight: 120 }}
        placeholder={failure ?? (sent ? m(msg("Sent")) : m(msg("Follow up")))}
      />
      <Pressable
        onPress={() => void submit()}
        layout={{ width: 48, height: 48, alignItems: "center", justifyContent: "center" }}
      >
        <Icon name="arrow.up" size={20} color={theme.primaryText} />
      </Pressable>
    </View>
  );
}

const lineColor = (theme: ReturnType<typeof useTheme>, tone: AgendaLineTone) =>
  tone === "success"
    ? theme.done
    : tone === "info"
      ? theme.primary
      : tone === "error"
        ? theme.danger
        : tone === "muted"
          ? theme.secondary
          : theme.subtleStrong;

export function AgendaItemScreen() {
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const { key, current } = useRoute().params as DetailRoutes["AgendaItem"];
  const insets = useSafeArea("bottom");
  const openThread = useOpenThread();
  const { tip, show } = useTip();
  const host =
    useSyncExternalStore(zenReading.subscribe, () => zenReading.snapshot().agendaHost) ?? null;
  const [openKey, setOpenKey] = useState(key);
  const {
    list,
    raw,
    later: deferredKeys,
    scope,
    now,
    projectNames,
  } = useAgendaList((current as ScopedThreadRef | null) ?? null, host, openKey);
  const { keys: order, opened: live } = list.review;
  const deferred = deferredKeys.includes(openKey);
  const index = order.indexOf(openKey);
  const { control: done, held: completing } = useActionDone(
    openKey,
    live,
    raw.get(openKey),
    order[index + 1] ?? null,
    (target) => {
      if (target && order.includes(target)) setOpenKey(target);
      else navigation.goBack();
    },
  );
  // An item that leaves the list while open stays on screen until the user moves on.
  const [held, setHeld] = useState<AgendaRowViewV3 | null>(null);
  if (live && live !== held) setHeld(live);
  const row = live ?? (held?.key === openKey ? held : null);
  useEffect(() => {
    if (row === null && order.length === 0) navigation.goBack();
  }, [row, order.length, navigation]);

  const step = (direction: 1 | -1) => {
    const next = order[index + direction];
    if (next !== undefined) setOpenKey(next);
  };
  const later = () => {
    agendaUi.toggleLater(openKey);
    if (deferred) return;
    const next = order[index + 1];
    if (next !== undefined) setOpenKey(next);
    else navigation.goBack();
  };
  const advance = () => {
    const next = order[index + 1] ?? order[index - 1];
    if (next === undefined || next === openKey) navigation.goBack();
    else setOpenKey(next);
  };
  const rawRow = row ? raw.get(row.key) : undefined;
  const source =
    row && scope === "all"
      ? agendaRowSource(
          row.host,
          row.projectId
            ? (projectNames.get(JSON.stringify([row.environmentId, row.projectId])) ?? null)
            : null,
        )
      : null;
  // A vertical swipe on the item's header region steps the stream: up for next, down for previous.
  const stepperRef = useRef({ step });
  useEffect(() => {
    stepperRef.current = { step };
  });
  // One recognizer per view it is attached to; inline in useMemo so React Compiler sees a fresh instance.
  const swipe = useMemo(() => {
    const pan = new PanGestureRecognizer();
    pan.minimumNumberOfTouches = 1;
    pan.maximumNumberOfTouches = 1;
    pan.onPan = (recognizer, view) => {
      if (recognizer.state !== GestureRecognizerState.Ended) return;
      const { x, y } = recognizer.translation(view);
      const direction = itemSwipe(x, y);
      if (direction !== null) stepperRef.current.step(direction === "next" ? 1 : -1);
    };
    return [pan];
  }, []);
  const bodySwipe = useMemo(() => {
    const pan = new PanGestureRecognizer();
    pan.minimumNumberOfTouches = 1;
    pan.maximumNumberOfTouches = 1;
    pan.onPan = (recognizer, view) => {
      if (recognizer.state !== GestureRecognizerState.Ended) return;
      const { x, y } = recognizer.translation(view);
      const direction = itemSwipe(x, y);
      if (direction !== null) stepperRef.current.step(direction === "next" ? 1 : -1);
    };
    return [pan];
  }, []);

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        title={{ text: index >= 0 ? `${index + 1} / ${order.length}` : "" }}
        menu={{
          title: m(msg("More")),
          items: [
            {
              id: "previous",
              title: m(msg("Previous")),
              icon: "chevron.left",
              disabled: index <= 0,
              onPress: () => step(-1),
            },
            {
              id: "next",
              title: m(msg("Next")),
              icon: "chevron.right",
              disabled: index < 0 || index >= order.length - 1,
              onPress: () => step(1),
            },
            ...(!completing && (live?.kind === "decide" || live?.kind === "act")
              ? [
                  {
                    id: "later",
                    title: deferred ? m(msg("Undo")) : m(msg("Later")),
                    icon: "clock" as const,
                    onPress: later,
                  },
                ]
              : []),
            {
              id: "list",
              title: m(msg("Agenda")),
              icon: "list.number",
              onPress: () => navigation.goBack(),
            },
          ],
        }}
      />
      <View
        gestureRecognizers={swipe}
        layout={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 12 }}
      >
        <View layout={{ flex: 1, flexShrink: 1 }}>
          {source && <SourceChip source={source} onTip={show} />}
        </View>
        <ScopeSegments
          current={(current as ScopedThreadRef | null) ?? null}
          selected={scope}
          iconOnly
          onSelect={agendaUi.setScope}
          onTip={show}
        />
      </View>
      {row?.kind === "decide" && (
        <DecisionBody
          key={row.key}
          view={row}
          context={rawRow?.context ?? null}
          now={now}
          onAnswered={advance}
          onTip={show}
          swipe={bodySwipe}
        />
      )}
      {row?.kind === "request" && (
        <RequestBody
          key={row.key}
          view={row}
          rawEta={rawRow?.etaState}
          asks={(rawRow?.asks ?? []).map((ask) => ({ at: ask.at, threadId: ask.quote.threadId }))}
          swipe={bodySwipe}
        />
      )}
      {row?.kind === "answer" && (
        <>
          <View layout={{ flex: 1 }}>
            <ScrollPage paddingHorizontal={16} gap={12}>
              <Text fontSize={18} fontWeight="semibold" color={theme.foreground}>
                {row.subject}
              </Text>
              <AnswerText view={row} />
              {row.message && (
                <Button
                  label={m(msg("Open answer"))}
                  icon="bubble.left"
                  onPress={() =>
                    openThread({
                      environmentId: row.environmentId,
                      threadId: row.message!.threadId,
                      title: row.title ?? "",
                    })
                  }
                />
              )}
            </ScrollPage>
          </View>
          {row.threadId !== null && <FollowUp key={row.key} view={row} />}
        </>
      )}
      {row?.kind === "act" && (
        <>
          <View layout={{ flex: 1 }}>
            <ScrollPage paddingHorizontal={16} gap={12}>
              <Text fontSize={18} fontWeight="semibold" color={theme.foreground}>
                {row.subject}
              </Text>
              <Text fontSize={12} color={theme.secondary}>
                {formatAge(Math.max(0, Math.floor((now - Date.parse(row.at)) / 60000)), m)}
              </Text>
            </ScrollPage>
          </View>
          {(done || (row.url && isWebUrl(row.url))) && (
            <View layout={{ padding: 12, paddingBottom: 12 + insets.bottom, gap: 8 }}>
              {done?.error && <Text color={theme.danger}>{done.error}</Text>}
              <View
                layout={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "flex-end",
                  gap: 8,
                }}
              >
                {row.url && isWebUrl(row.url) && (
                  <Button label={m(msg("Open"))} onPress={() => openUrl(row.url!)} />
                )}
                {done && (
                  <Button
                    label={
                      done.error ? m(msg("Retry")) : done.undo ? m(msg("Undo")) : m(msg("Done"))
                    }
                    tone="primary"
                    disabled={done.pending}
                    onPress={done.press}
                  />
                )}
              </View>
            </View>
          )}
        </>
      )}
      {row === null && (
        <View layout={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
          <Text color={theme.secondary}>{m(msg("Unavailable"))}</Text>
        </View>
      )}
      <View layout={{ position: "absolute", left: 0, right: 0, bottom: 0 }}>
        <CallRow subject={row?.subject ?? null} onTip={show} />
      </View>
      <TipBar tip={tip} bottom={insets.bottom + 96} />
    </View>
  );
}
