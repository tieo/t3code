import type { AgendaRowSource } from "@t3tools/client-runtime/state/agenda";
import type {
  AgendaEtaDisplay,
  AgendaBlockedTarget,
} from "@t3tools/client-runtime/state/agenda-stage-v3";
import {
  AGENDA_PROMISED_LABEL,
  type AgendaRowViewV3,
} from "@t3tools/client-runtime/state/agenda-v3";
import { useGT, useMessages } from "gt-react-native";
import { type ComponentRef, useEffect, useRef } from "react";
import { AccessibilityInfo, Pressable, View, findNodeHandle } from "react-native";
import ReanimatedSwipeable, {
  type SwipeableMethods,
} from "react-native-gesture-handler/ReanimatedSwipeable";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { useZenColors } from "../zen-overview/ZenStyle";
import { useAgendaAction } from "./agendaActions";
import { agendaRetryStartThread, agendaStartThread, startThreadKey } from "./agendaRequestActions";
import { TextButton } from "./AgendaOrb";
import {
  BLOCKED_ICON,
  THREAD_STATE_ICON,
  agendaRowChips,
  etaText,
  formatClock,
} from "./agendaModel";

export type AgendaRowActions = {
  readonly onOpen: () => void;
  readonly onOpenThread: (threadId: string) => void;
  readonly onBlocked: (target: AgendaBlockedTarget) => void;
  readonly onEta: () => void;
};

export function useEtaWords() {
  const gt = useGT();
  return {
    time: (time: string) => time,
    late: (time: string) => gt`late, now ${{ time }}`,
    overdueSince: (time: string) => gt`overdue since ${{ time }}`,
    overdue: gt`Overdue`,
    asked: gt`ETA asked`,
    none: gt`No ETA`,
  };
}

export function ThreadChip(props: {
  readonly thread: Extract<AgendaRowViewV3, { kind: "request" }>["thread"];
  readonly request: { readonly key: string; readonly environmentId: string; readonly id: string };
  readonly onOpenThread: (threadId: string) => void;
  /** In a list row: a text link, no pill. */
  readonly plain?: boolean;
}) {
  const gt = useGT();
  const colors = useZenColors();
  const { thread, request } = props;
  const start = useAgendaAction(startThreadKey(request));
  if (thread.state === "none" && start.phase === "done") {
    return (
      <ThreadChip
        thread={{
          state: "unknown",
          threadId: start.result,
          name: gt`New thread`,
          startable: false,
        }}
        request={request}
        onOpenThread={props.onOpenThread}
      />
    );
  }
  if (thread.state === "none") {
    return (
      <View
        accessibilityRole="text"
        accessibilityLabel={gt`Thread: none yet`}
        className="h-7 flex-row items-center gap-1 self-start rounded-full border px-3"
        style={{ borderColor: colors.line }}
      >
        <SymbolView name={THREAD_STATE_ICON.none} size={14} tintColor={colors.muted} />
        <Text style={{ color: colors.muted, fontSize: 13 }}>{gt`No thread`}</Text>
      </View>
    );
  }
  const tint =
    thread.state === "running" || thread.state === "done"
      ? colors.mint
      : thread.state === "waiting_on_you"
        ? colors.gold
        : colors.muted;
  const name = thread.name;
  const hover = {
    running: gt`Running: open ${{ name }}`,
    waiting_on_you: gt`Waiting on you: open ${{ name }}`,
    idle: gt`Idle: open ${{ name }}`,
    done: gt`Done: open ${{ name }}`,
    unknown: gt`State unknown: open ${{ name }}`,
  }[thread.state];
  return (
    <Pressable
      accessibilityRole="link"
      accessibilityLabel={hover}
      className={
        props.plain ? "min-h-6 justify-center self-start" : "min-h-[48px] justify-center self-start"
      }
      onPress={() => props.onOpenThread(thread.threadId)}
    >
      <View
        className={
          props.plain
            ? "h-6 max-w-full flex-row items-center gap-1"
            : "h-7 max-w-full flex-row items-center gap-1 rounded-full px-3"
        }
        style={props.plain ? undefined : { backgroundColor: colors.panel }}
      >
        <SymbolView name={THREAD_STATE_ICON[thread.state]} size={14} tintColor={tint} />
        <Text numberOfLines={1} style={{ color: colors.ink, fontSize: 13, flexShrink: 1 }}>
          {name}
        </Text>
      </View>
    </Pressable>
  );
}

export function StartThreadButton(props: {
  readonly request: { readonly key: string; readonly environmentId: string; readonly id: string };
}) {
  const gt = useGT();
  const colors = useZenColors();
  const { request } = props;
  const start = useAgendaAction(startThreadKey(request));
  if (start.phase === "done") return null;
  const pending = start.phase === "pending";
  return (
    <View className="flex-row flex-wrap items-center gap-x-2 px-4 py-2">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`Start thread`}
        accessibilityState={{ busy: pending, disabled: pending }}
        accessibilityHint={gt`Start a thread for this request; your text is its first message`}
        disabled={pending}
        className="min-h-[48px] justify-center self-start"
        onPress={() => agendaStartThread(request)}
      >
        <View
          className="h-9 flex-row items-center gap-2 rounded-full px-4"
          style={{ backgroundColor: colors.zen }}
        >
          {pending ? <AppActivityIndicator /> : null}
          <Text style={{ color: colors.bg, fontSize: 14 }}>{gt`Start thread`}</Text>
        </View>
      </Pressable>
      {start.phase === "failed" ? (
        <>
          <Text style={{ color: colors.red, fontSize: 13 }}>{start.reason}</Text>
          <TextButton label={gt`Retry`} onPress={() => agendaRetryStartThread(request)} />
        </>
      ) : null}
    </View>
  );
}

export function EtaChip(props: {
  readonly eta: AgendaEtaDisplay;
  readonly now: number;
  readonly onPress: () => void;
  readonly plain?: boolean;
}) {
  const colors = useZenColors();
  const words = useEtaWords();
  const locale = useFormattingLocale();
  const warn = props.eta.kind === "late" || props.eta.kind === "overdue";
  const text = etaText(props.eta, words, (iso) => formatClock(iso, props.now, locale));
  return (
    <Pressable
      accessibilityRole="button"
      className={props.plain ? "min-h-6 justify-center" : "min-h-[48px] justify-center"}
      onPress={props.onPress}
      accessibilityHint={text}
    >
      <View
        className={
          props.plain
            ? "h-6 flex-row items-center gap-1"
            : "h-7 flex-row items-center gap-1 rounded-full px-3"
        }
        style={props.plain ? undefined : { backgroundColor: colors.panel }}
      >
        <SymbolView
          name={warn ? "clock.badge.exclamationmark" : "clock"}
          size={14}
          tintColor={warn ? colors.gold : colors.muted}
        />
        <Text style={{ color: warn ? colors.gold : colors.ink, fontSize: 13 }}>{text}</Text>
      </View>
    </Pressable>
  );
}

/** Marks a row the agent promised on its own. */
export function PromisedTag() {
  const colors = useZenColors();
  const m = useMessages();
  return (
    <View
      accessible
      accessibilityLabel={m(AGENDA_PROMISED_LABEL)}
      className="flex-row items-center gap-1"
    >
      <SymbolView name="hand.raised" size={13} tintColor={colors.muted} />
      <Text style={{ color: colors.muted, fontSize: 12 }}>{m(AGENDA_PROMISED_LABEL)}</Text>
    </View>
  );
}

export function BlockedChip(props: {
  readonly kind: keyof typeof BLOCKED_ICON;
  readonly label: string;
  readonly onPress: () => void;
  readonly plain?: boolean;
}) {
  const colors = useZenColors();
  return (
    <Pressable
      accessibilityRole="button"
      className={props.plain ? "min-h-6 justify-center" : "min-h-[48px] justify-center"}
      onPress={props.onPress}
      accessibilityHint={props.label}
    >
      <View
        className={
          props.plain
            ? "h-6 max-w-full flex-row items-center gap-1"
            : "h-7 max-w-full flex-row items-center gap-1 rounded-full px-3"
        }
        style={props.plain ? undefined : { backgroundColor: colors.panel }}
      >
        <SymbolView name={BLOCKED_ICON[props.kind]} size={14} tintColor={colors.gold} />
        <Text numberOfLines={1} style={{ color: colors.ink, fontSize: 13, flexShrink: 1 }}>
          {props.label}
        </Text>
      </View>
    </Pressable>
  );
}

export type RowDismiss = {
  readonly pending: boolean;
  readonly error: string | null;
  readonly onDismiss: () => void;
};

/** Moves screen reader focus to the element once it is on screen, then reports it done. */
function useScreenReaderFocus(focus: boolean, onFocused?: () => void) {
  const ref = useRef<ComponentRef<typeof View>>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- screen reader focus lives outside React and can only move once the element is mounted
  useEffect(() => {
    if (!focus) return;
    const node = ref.current ? findNodeHandle(ref.current) : null;
    if (node != null) AccessibilityInfo.setAccessibilityFocus(node);
    onFocused?.();
  }, [focus, onFocused]);
  return ref;
}

const DISMISS_ACTION_WIDTH = 88;

function DismissSwipeable(props: {
  readonly enabled: boolean;
  readonly onDismiss: () => void;
  readonly children: React.ReactNode;
}) {
  const swipeable = useRef<SwipeableMethods | null>(null);
  const gt = useGT();
  const colors = useZenColors();
  const dismiss = () => {
    swipeable.current?.close();
    props.onDismiss();
  };
  return (
    <ReanimatedSwipeable
      ref={swipeable}
      enabled={props.enabled}
      friction={2}
      rightThreshold={40}
      overshootRight={false}
      failOffsetY={[-12, 12]}
      onSwipeableOpen={(direction) => {
        // oxlint-disable-next-line typescript/no-unsafe-enum-comparison -- SwipeDirection.RIGHT is the string "right" at runtime, and comparing the literal avoids a runtime import of the enum from the library's internal props module
        if (direction === "right") dismiss();
      }}
      renderRightActions={() => (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Dismiss`}
          onPress={dismiss}
          className="items-center justify-center"
          style={{ width: DISMISS_ACTION_WIDTH, backgroundColor: colors.panel }}
        >
          <SymbolView name="xmark" size={16} tintColor={colors.ink} />
          <Text style={{ color: colors.ink, fontSize: 12, paddingTop: 4 }}>{gt`Dismiss`}</Text>
        </Pressable>
      )}
    >
      {props.children}
    </ReanimatedSwipeable>
  );
}

/** Stands where a dismissed answer row was while its dismissal can still be taken back. */
export function AnswerUndoRow(props: {
  readonly pending: boolean;
  readonly error: string | null;
  readonly onUndo: () => void;
}) {
  const gt = useGT();
  const colors = useZenColors();
  const button = useScreenReaderFocus(true);
  const label = props.error === null ? gt`Undo` : gt`Retry`;
  return (
    <View
      accessibilityLiveRegion="polite"
      className="min-h-[48px] flex-row items-center gap-3 px-4"
      style={{ backgroundColor: colors.panel }}
    >
      <SymbolView name="text.bubble" size={16} tintColor={colors.muted} />
      <View className="flex-1">
        {props.error === null ? null : (
          <Text accessibilityRole="alert" style={{ color: colors.red, fontSize: 13 }}>
            {props.error}
          </Text>
        )}
      </View>
      <Pressable
        ref={button}
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityState={{ busy: props.pending, disabled: props.pending }}
        disabled={props.pending}
        className="min-h-[48px] flex-row items-center gap-2 px-2"
        onPress={props.onUndo}
      >
        {props.pending ? (
          <AppActivityIndicator />
        ) : (
          <SymbolView
            name={props.error === null ? "arrow.uturn.backward" : "arrow.clockwise"}
            size={16}
            tintColor={colors.zen}
          />
        )}
        <Text style={{ color: colors.zen }}>{label}</Text>
      </Pressable>
    </View>
  );
}

export function AgendaRowView(
  props: {
    readonly row: AgendaRowViewV3;
    readonly eta: AgendaEtaDisplay | null;
    readonly blockedTarget: AgendaBlockedTarget;
    readonly source: AgendaRowSource | null;
    readonly age: string;
    readonly now: number;
    readonly dismiss?: RowDismiss | undefined;
    /** Screen reader focus lands on this row, as when an undo window hands it over. */
    readonly focus?: boolean;
    readonly onFocused?: () => void;
  } & AgendaRowActions,
) {
  const { row, dismiss, source } = props;
  const colors = useZenColors();
  const gt = useGT();
  const hover = row.subject;
  const chips = agendaRowChips(row, props.eta, props.blockedTarget);
  const open = useScreenReaderFocus(props.focus === true, props.onFocused);
  const normalizedProject = source?.project?.trim().toLowerCase() || null;
  const normalizedTitle = row.title?.trim().toLowerCase() || null;
  const showTitle =
    row.kind !== "request" &&
    Boolean(row.title) &&
    (normalizedProject === null || normalizedTitle !== normalizedProject);
  const body = (
    <View style={{ backgroundColor: colors.bg }}>
      <View className="flex-row items-start">
        <View className="min-h-[48px] flex-1 justify-center px-4 py-1.5">
          <Pressable
            ref={open}
            accessibilityRole="button"
            accessibilityLabel={row.subject}
            onPress={props.onOpen}
            accessibilityHint={hover}
          >
            <View className="flex-row items-baseline gap-2">
              <Text
                numberOfLines={1}
                style={{
                  color: row.available ? colors.ink : colors.muted,
                  fontWeight: "600",
                  flex: 1,
                }}
              >
                {row.subject}
              </Text>
              <Text style={{ color: colors.muted, fontSize: 12, flexShrink: 0 }}>{props.age}</Text>
            </View>
            {row.kind === "answer" && row.questionText ? (
              <Text numberOfLines={1} style={{ color: colors.muted, fontSize: 12 }}>
                {row.questionText}
              </Text>
            ) : null}
          </Pressable>
          <View className="flex-row items-center gap-x-2 overflow-hidden">
            {source ? (
              <Text
                numberOfLines={1}
                accessibilityLabel={source.full}
                onPress={props.onOpen}
                style={{ fontSize: 12, flexShrink: 1 }}
              >
                {source.host ? (
                  <Text style={{ color: colors.muted, fontSize: 12 }}>{source.host}</Text>
                ) : null}
                {source.host && source.project ? (
                  <Text style={{ color: colors.muted, fontSize: 12 }}>/</Text>
                ) : null}
                {source.project ? (
                  <Text style={{ color: colors.ink, fontSize: 12 }}>{source.project}</Text>
                ) : null}
              </Text>
            ) : null}
            {showTitle ? (
              <Text
                numberOfLines={1}
                onPress={props.onOpen}
                style={{ color: colors.muted, fontSize: 12, flexShrink: 1 }}
              >
                {row.title}
              </Text>
            ) : null}
            {!row.available ? (
              <Text onPress={props.onOpen} style={{ color: colors.gold, fontSize: 12 }}>
                {gt`Unavailable`}
              </Text>
            ) : null}
            {row.kind === "request" && chips.eta ? (
              <EtaChip plain eta={chips.eta.display} now={props.now} onPress={props.onEta} />
            ) : null}
            {row.kind === "request" && chips.blocked ? (
              <BlockedChip
                plain
                kind={chips.blocked.kind}
                label={chips.blocked.label}
                onPress={() => props.onBlocked(chips.blocked!.target)}
              />
            ) : null}
            {row.kind === "request" && row.thread.state !== "none" ? (
              <ThreadChip
                plain
                thread={row.thread}
                request={row}
                onOpenThread={props.onOpenThread}
              />
            ) : null}
            {row.promised ? <PromisedTag /> : null}
          </View>
        </View>
        {dismiss ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Dismiss`}
            accessibilityState={{ busy: dismiss.pending, disabled: dismiss.pending }}
            disabled={dismiss.pending}
            className="h-12 w-12 items-center justify-center"
            onPress={dismiss.onDismiss}
          >
            {dismiss.pending ? (
              <AppActivityIndicator />
            ) : (
              <SymbolView name="xmark" size={16} tintColor={colors.muted} />
            )}
          </Pressable>
        ) : null}
      </View>
      {dismiss?.error ? (
        <View className="flex-row flex-wrap items-center gap-x-3 px-4">
          <Text accessibilityRole="alert" style={{ color: colors.red, fontSize: 13 }}>
            {dismiss.error}
          </Text>
          <TextButton label={gt`Retry`} onPress={dismiss.onDismiss} />
        </View>
      ) : null}
    </View>
  );
  if (!dismiss) return body;
  return (
    <DismissSwipeable enabled={!dismiss.pending} onDismiss={dismiss.onDismiss}>
      {body}
    </DismissSwipeable>
  );
}
