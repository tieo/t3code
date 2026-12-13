import { seenDwellMs, type ClientInfoItem } from "@t3tools/client-runtime/state/info-items";
import type { EnvironmentId, InfoItemId } from "@t3tools/contracts";
import { useEffect, useEffectEvent } from "react";
import {
  cancelAnimation,
  Easing,
  useSharedValue,
  withTiming,
  type SharedValue,
} from "react-native-reanimated";

export type ItemReport = (
  environmentId: EnvironmentId,
  itemIds: ReadonlyArray<InfoItemId>,
) => Promise<boolean>;

const itemKey = (item: Pick<ClientInfoItem, "environmentId" | "itemId">) =>
  `${item.environmentId}\n${item.itemId}`;

// The most ids one mark call takes.
const MARK_LIMIT = 200;

// Rows read together within this window go to the server in one call per machine.
export const SEEN_BATCH_MS = 400;

/**
 * Reports each item to the server once however often lists change. A failed report forgets the
 * items again, so the next list or dwell sends them anew instead of losing them.
 */
export function createItemReporter(batchMs = 0) {
  const reported = new Set<string>();
  let queued: ClientInfoItem[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let send: ItemReport | null = null;
  const flush = () => {
    timer = undefined;
    const items = queued;
    queued = [];
    const groups = new Map<EnvironmentId, InfoItemId[]>();
    for (const item of items) {
      groups.set(item.environmentId, [...(groups.get(item.environmentId) ?? []), item.itemId]);
    }
    const report = send!;
    for (const [environmentId, ids] of groups) {
      for (let start = 0; start < ids.length; start += MARK_LIMIT) {
        const itemIds = ids.slice(start, start + MARK_LIMIT);
        void report(environmentId, itemIds).then((ok) => {
          if (ok) return;
          for (const itemId of itemIds) reported.delete(itemKey({ environmentId, itemId }));
        });
      }
    }
  };
  return (items: ReadonlyArray<ClientInfoItem>, report: ItemReport) => {
    send = report;
    const fresh = items.filter((item) => !reported.has(itemKey(item)));
    if (fresh.length === 0) return;
    for (const item of fresh) reported.add(itemKey(item));
    queued.push(...fresh);
    if (batchMs === 0) flush();
    else timer ??= setTimeout(flush, batchMs);
  };
}

/**
 * While a row is on screen it fills once over its dwell time, then its items count as read.
 * The timer and the fill are one-shot: leaving the screen or the app starts both over.
 */
export function useSeenDwell(input: {
  readonly items: ReadonlyArray<ClientInfoItem>;
  readonly dwelling: boolean;
  readonly onSeen: (items: ReadonlyArray<ClientInfoItem>) => void;
}): { readonly fill: SharedValue<number>; readonly active: boolean } {
  const fill = useSharedValue(0);
  const { items, dwelling, onSeen } = input;
  const active = dwelling && items.length > 0;
  const ms = seenDwellMs(items.map((item) => item.text).join(" "));
  const ids = items
    .map((item) => JSON.stringify([item.environmentId, item.itemId, item.createdAt]))
    .join("\n");
  // The timer reads the items when it fires; ones that changed meanwhile start a new timer.
  const markRead = useEffectEvent((expected: string) => {
    if (expected === ids) onSeen(items);
  });
  const start = useEffectEvent(() => {
    fill.set(0);
    fill.set(withTiming(1, { duration: ms, easing: Easing.linear }));
  });
  const stop = useEffectEvent((reset: boolean) => {
    cancelAnimation(fill);
    if (reset) fill.set(0);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- runs the dwell timer and its one-shot meter while the row is on screen; the same items keep the timer
  useEffect(() => {
    if (!active) {
      stop(true);
      return;
    }
    start();
    const timer = setTimeout(() => markRead(ids), ms);
    return () => {
      clearTimeout(timer);
      stop(false);
    };
  }, [active, ids, ms]);
  return { fill, active };
}
