import { useAtomValue } from "@effect/atom-react";
import { type CardTopic, cardTopic, seenDwellMs } from "@t3tools/client-runtime/state/info-items";
import {
  type ZenRowItem,
  zenPinPage,
  zenPinStep,
  zenThreadPins,
} from "@t3tools/client-runtime/state/zen-overview";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-i18n";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ScrollView, ScrollViewContent, Text, View, type ViewRef } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useIsFocused } from "../../lib/screenState.ts";
import { useSecondClock } from "../../lib/useSecondClock.ts";
import { openAppLink } from "../../navigation/rootNavigation.ts";
import { currentAppState, onAppStateChange } from "../../platform/deviceSignals.ts";
import { serverEnvironment } from "../../state/server.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { Card } from "../thread/RequestCards.tsx";
import { SeenTracker, SeenTrackerContext, useSeenDwell } from "./seenTracker.ts";
import { isUnreadResult, TYPE_ICON, typeLabel } from "./zenPresentation.ts";
import { ActControls, DecideControls } from "./ZenOverviewRow.tsx";
import { markSeen } from "./zenState.ts";

/** About 40 % of a phone screen; a longer card scrolls inside. */
const MAX_BODY_HEIGHT = 240;

const subscribeAppState = (onChange: () => void) => onAppStateChange(onChange);
const appActive = () => currentAppState() === "active";

function Pager(props: {
  readonly index: number;
  readonly total: number;
  readonly onStep: (delta: -1 | 1) => void;
}) {
  const theme = useTheme();
  const step = (delta: -1 | 1, icon: string) => {
    const disabled = props.index + delta < 0 || props.index + delta >= props.total;
    return (
      <Pressable
        onPress={disabled ? () => {} : () => props.onStep(delta)}
        layout={{
          width: 32,
          height: 32,
          margin: -8,
          justifyContent: "center",
          alignItems: "center",
        }}
      >
        <Icon name={icon} size={14} color={disabled ? theme.subtleStrong : theme.iconMuted} />
      </Pressable>
    );
  };
  return (
    <View layout={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
      {step(-1, "chevron.left")}
      <Pressable onPress={() => openAppLink({ kind: "zen" })}>
        <Text fontSize={12} color={theme.muted}>
          {`${props.index + 1}/${props.total}`}
        </Text>
      </Pressable>
      {step(1, "chevron.right")}
    </View>
  );
}

function Pin(props: {
  readonly item: ZenRowItem;
  readonly topic: CardTopic;
  readonly page: { readonly index: number; readonly total: number };
  readonly onStep: (delta: -1 | 1) => void;
  readonly onSeen: () => void;
  readonly onDismiss: (() => void) | null;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { item } = props;
  const unread = isUnreadResult(item);
  const { cardRef } = useSeenDwell({
    active: unread,
    dwellMs: seenDwellMs(item.text),
    onSeen: props.onSeen,
  });
  const tint =
    item.type === "failure" ? theme.danger : item.type === "result" ? theme.done : theme.warning;
  return (
    <View ref={cardRef} layout={{ gap: 6 }}>
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <Icon name={TYPE_ICON[item.type]} size={13} color={tint} />
        <Text fontSize={12} fontWeight="bold" color={theme.secondary} layout={{ flex: 1 }}>
          {typeLabel(item.type, m)}
        </Text>
        {props.page.total > 1 ? (
          <Pager index={props.page.index} total={props.page.total} onStep={props.onStep} />
        ) : null}
        {props.onDismiss === null ? null : (
          <Pressable
            onPress={props.onDismiss}
            layout={{
              width: 32,
              height: 32,
              margin: -8,
              justifyContent: "center",
              alignItems: "center",
            }}
          >
            <Icon name="xmark" size={14} color={theme.muted} />
          </Pressable>
        )}
      </View>
      <Text fontSize={13} fontWeight="bold" color={theme.foreground}>
        {props.topic.kind === "openItem"
          ? props.topic.text
          : props.topic.kind === "thread"
            ? props.topic.title
            : m(msg("Unknown topic"))}
      </Text>
      <ScrollView isNestedScrollingEnabled layout={{ maxHeight: MAX_BODY_HEIGHT }}>
        <ScrollViewContent layout={{ gap: 6 }}>
          <Text fontSize={14} lineHeight={20} color={theme.foreground}>
            {item.text}
          </Text>
          {item.open && item.type === "decide" ? (
            <DecideControls key={item.key} item={item} />
          ) : null}
          {item.open && item.type === "act" ? <ActControls key={item.key} item={item} /> : null}
        </ScrollViewContent>
      </ScrollView>
    </View>
  );
}

/**
 * What the session told the user and still waits on, pinned above the composer like an approval:
 * the thread's own decisions, actions and unread results with their controls. A result counts
 * as read once it stayed on screen for its dwell time, and stays here until the thread closes.
 */
export function ThreadZenPins(props: {
  readonly threadRef: ScopedThreadRef;
  /** The session's title, null while it is not known. */
  readonly threadTitle: string | null;
}) {
  const { threadRef } = props;
  const live = useAtomValue(
    serverEnvironment.infoItemsLive({ environmentId: threadRef.environmentId, input: {} }),
  );
  const openItemsLive = useAtomValue(
    serverEnvironment.openItemsLive({ environmentId: threadRef.environmentId, input: {} }),
  );
  const now = useSecondClock(true, (ms) => Math.floor(ms / 60_000) * 60_000);
  const focused = useIsFocused();
  const active = useSyncExternalStore(subscribeAppState, appActive);
  const [keep, setKeep] = useState<ReadonlySet<string>>(() => new Set());
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(() => new Set());
  const [selected, setSelected] = useState<{ readonly key: string | null; readonly index: number }>(
    { key: null, index: 0 },
  );
  const [tracker] = useState(() => new SeenTracker());
  const viewportRef = useRef<ViewRef | null>(null);
  // The tracker polls native frames, outside React.
  useEffect(() => tracker.setReadable(focused && active), [tracker, focused, active]);
  useEffect(() => {
    tracker.measureAgainst(() => viewportRef.current);
    return () => tracker.dispose();
  }, [tracker]);

  const items = AsyncResult.isSuccess(live)
    ? live.value.items.map((item) => ({ ...item, environmentId: threadRef.environmentId }))
    : [];
  const pins = zenThreadPins({
    items,
    thread: threadRef,
    keep,
    now: new Date(now).toISOString(),
  }).filter((item) => item.infoItem === undefined || !dismissed.has(item.infoItem.itemId));
  const page = zenPinPage(pins, selected);
  if (page === null) return null;
  const step = (delta: -1 | 1) => {
    const next = zenPinStep(pins, page, delta);
    if (next !== null) setSelected({ key: next.key, index: page.index + delta });
  };
  const item = page.item;
  const info = item.infoItem;
  return (
    <SeenTrackerContext.Provider value={tracker}>
      <View ref={viewportRef}>
        <Card>
          <Pin
            key={item.key}
            item={item}
            topic={cardTopic({
              about: info?.about,
              openItems: AsyncResult.isSuccess(openItemsLive) ? openItemsLive.value.items : [],
              threadTitle: props.threadTitle,
            })}
            page={page}
            onStep={step}
            onSeen={() => {
              if (info === undefined) return;
              setKeep((current) => new Set([...current, info.itemId]));
              markSeen([info]);
            }}
            onDismiss={
              info === undefined || item.open
                ? null
                : () => {
                    setDismissed((current) => new Set([...current, info.itemId]));
                    markSeen([info]);
                  }
            }
          />
        </Card>
      </View>
    </SeenTrackerContext.Provider>
  );
}
