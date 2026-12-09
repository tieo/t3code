import { useAtomValue } from "@effect/atom-react";
import type { ClientInfoItem } from "@t3tools/client-runtime/state/info-items";
import { type ZenRowItem, zenThreadPins } from "@t3tools/client-runtime/state/zen-overview";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useIsFocused } from "@react-navigation/native";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { useAppActive } from "../../lib/appState";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { openZenOverview } from "./zen-overview-navigation";
import { useZenNow } from "./useZenOverview";
import { ZEN_TYPE_ICONS, useTypeLabel } from "./ZenOverviewRow";
import { ZenRowControls } from "./ZenRowControls";
import { createItemReporter, SEEN_BATCH_MS, useSeenDwell, type ItemReport } from "./zenSeen";

/** More would push the conversation off a phone screen; the rest are a tap away. */
const MAX_PINS = 3;

const reportSeen = createItemReporter(SEEN_BATCH_MS);

function PinRow(props: {
  readonly item: ZenRowItem;
  readonly thread: ScopedThreadRef;
  readonly onDismiss: (() => void) | null;
}) {
  const gt = useGT();
  const typeLabel = useTypeLabel();
  const { item } = props;
  const tint =
    item.type === "failure"
      ? "accent-danger-foreground"
      : item.type === "result"
        ? "accent-adaptive-emerald-600-400"
        : "accent-warning-foreground";
  return (
    <View className="gap-1">
      <View className="flex-row items-center gap-1.5">
        <SymbolView name={ZEN_TYPE_ICONS[item.type]} size={13} tintColorClassName={tint} />
        <Text textRole="label" className="flex-1 text-foreground-secondary">
          {typeLabel(item.type)}
        </Text>
        {props.onDismiss === null ? null : (
          <Pressable
            accessibilityLabel={gt`Mark as read`}
            accessibilityRole="button"
            hitSlop={12}
            onPress={props.onDismiss}
            className="p-1 active:opacity-60"
          >
            <SymbolView
              name="xmark"
              size={14}
              tintColorClassName="accent-icon-muted"
              type="monochrome"
            />
          </Pressable>
        )}
      </View>
      <Text selectable textRole="footnote" numberOfLines={4} className="text-foreground">
        {item.text}
      </Text>
      <ZenRowControls key={item.key} item={item} thread={props.thread} />
    </View>
  );
}

/**
 * What the session told the user and still waits on, pinned above the composer like an approval:
 * the thread's own decisions, actions and unread results with their controls. A result counts
 * as read once it stayed on screen for its dwell time, and stays here until the thread closes.
 */
export function ThreadZenPins(props: { readonly thread: ScopedThreadRef }) {
  const gt = useGT();
  const { thread } = props;
  const live = useAtomValue(
    serverEnvironment.infoItemsLive({ environmentId: thread.environmentId, input: {} }),
  );
  const now = useZenNow();
  const appActive = useAppActive();
  const focused = useIsFocused();
  const [keep, setKeep] = useState<ReadonlySet<string>>(new Set());
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(new Set());
  const markSeen = useAtomCommand(serverEnvironment.markInfoItemsSeen, {
    label: "info items seen",
  });
  const sendSeen: ItemReport = async (environmentId, itemIds) =>
    (await markSeen({ environmentId, input: { itemIds: [...itemIds] } }))._tag === "Success";
  const items: ReadonlyArray<ClientInfoItem> = AsyncResult.isSuccess(live)
    ? live.value.items.map((item) => ({ ...item, environmentId: thread.environmentId }))
    : [];
  const pins = zenThreadPins({ items, thread, keep, now: new Date(now).toISOString() }).filter(
    (item) => item.infoItem === undefined || !dismissed.has(item.infoItem.itemId),
  );
  const shown = pins.slice(0, MAX_PINS);
  const unread = shown.flatMap((item) =>
    item.infoItem !== undefined &&
    (item.type === "result" || item.type === "failure") &&
    (item.tick === "stored" || item.tick === "delivered")
      ? [item.infoItem]
      : [],
  );
  const read = (seen: ReadonlyArray<ClientInfoItem>) => {
    setKeep((current) => new Set([...current, ...seen.map((item) => item.itemId)]));
    reportSeen(seen, sendSeen);
  };
  useSeenDwell({ items: unread, dwelling: appActive && focused, onSeen: read });
  if (shown.length === 0) return null;
  const more = pins.length - shown.length;
  return (
    <View className="px-4 pb-3">
      <View className="gap-3 rounded-[20px] border-continuous bg-card p-4">
        {shown.map((item) => {
          const info = item.infoItem;
          const dismissible = info !== undefined && !item.open;
          return (
            <PinRow
              key={item.key}
              item={item}
              thread={thread}
              onDismiss={
                dismissible
                  ? () => {
                      setDismissed((current) => new Set([...current, info.itemId]));
                      reportSeen([info], sendSeen);
                    }
                  : null
              }
            />
          );
        })}
        {more > 0 ? (
          <Pressable
            accessibilityRole="button"
            accessibilityHint={gt`Opens the Zen overview`}
            onPress={openZenOverview}
            className="self-start active:opacity-60"
          >
            <Text textRole="label" className="text-foreground-muted">
              {gt`${{ count: more }} more`}
            </Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}
