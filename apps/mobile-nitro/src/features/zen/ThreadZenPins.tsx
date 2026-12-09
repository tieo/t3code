import { useAtomValue } from "@effect/atom-react";
import { seenDwellMs } from "@t3tools/client-runtime/state/info-items";
import { type ZenRowItem, zenThreadPins } from "@t3tools/client-runtime/state/zen-overview";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-i18n";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Text, View, type ViewRef } from "nitro-ui-renderer";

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

/** More would push the conversation off a phone screen; the rest are a tap away. */
const MAX_PINS = 3;

const subscribeAppState = (onChange: () => void) => onAppStateChange(onChange);
const appActive = () => currentAppState() === "active";

function Pin(props: {
  readonly item: ZenRowItem;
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
      <Text fontSize={14} lineHeight={20} color={theme.foreground} numberOfLines={4}>
        {item.text}
      </Text>
      {item.open && item.type === "decide" ? <DecideControls key={item.key} item={item} /> : null}
      {item.open && item.type === "act" ? <ActControls key={item.key} item={item} /> : null}
    </View>
  );
}

/**
 * What the session told the user and still waits on, pinned above the composer like an approval:
 * the thread's own decisions, actions and unread results with their controls. A result counts
 * as read once it stayed on screen for its dwell time, and stays here until the thread closes.
 */
export function ThreadZenPins(props: { readonly threadRef: ScopedThreadRef }) {
  const theme = useTheme();
  const m = useMessages();
  const { threadRef } = props;
  const live = useAtomValue(
    serverEnvironment.infoItemsLive({ environmentId: threadRef.environmentId, input: {} }),
  );
  const now = useSecondClock(true, (ms) => Math.floor(ms / 60_000) * 60_000);
  const focused = useIsFocused();
  const active = useSyncExternalStore(subscribeAppState, appActive);
  const [keep, setKeep] = useState<ReadonlySet<string>>(() => new Set());
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(() => new Set());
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
  const shown = pins.slice(0, MAX_PINS);
  if (shown.length === 0) return null;
  const more = pins.length - shown.length;
  return (
    <SeenTrackerContext.Provider value={tracker}>
      <View ref={viewportRef}>
        <Card>
          {shown.map((item) => {
            const info = item.infoItem;
            return (
              <Pin
                key={item.key}
                item={item}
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
            );
          })}
          {more > 0 ? (
            <Pressable onPress={() => openAppLink({ kind: "zen" })}>
              <Text fontSize={12} color={theme.muted}>
                {m(msg`${{ count: more }} more`)}
              </Text>
            </Pressable>
          ) : null}
        </Card>
      </View>
    </SeenTrackerContext.Provider>
  );
}
