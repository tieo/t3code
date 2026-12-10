import type { ZenItem } from "@t3tools/client-runtime/state/zen-queue";

import type { ZenThreadInfo } from "./zenMachine";

/** What the machine is told about the queue; it hears of a change only when this differs. */
export interface ZenQueueSnapshot {
  readonly items: ReadonlyArray<ZenItem>;
  readonly threads: ReadonlyMap<string, ZenThreadInfo>;
}

export function sameZenQueueInput(a: ZenQueueSnapshot | null, b: ZenQueueSnapshot): boolean {
  if (a === null) return false;
  if (a.items.length !== b.items.length || a.threads.size !== b.threads.size) return false;
  for (let i = 0; i < a.items.length; i++) {
    const left = a.items[i]!;
    const right = b.items[i]!;
    if (
      left.key !== right.key ||
      left.kind !== right.kind ||
      left.revision !== right.revision ||
      left.requestId !== right.requestId ||
      left.since !== right.since ||
      left.rank !== right.rank ||
      // A digest that arrives, finishes or is replaced changes what the card shows.
      left.digest?.runId !== right.digest?.runId ||
      left.digest?.status !== right.digest?.status ||
      left.digest?.createdAt !== right.digest?.createdAt ||
      left.repliedWithoutAnswer !== right.repliedWithoutAnswer ||
      left.openItems.length !== right.openItems.length
    )
      return false;
    for (let j = 0; j < left.openItems.length; j++) {
      const l = left.openItems[j]!;
      const r = right.openItems[j]!;
      if (l.itemId !== r.itemId || l.lastProgressAt !== r.lastProgressAt) return false;
    }
  }
  for (const [key, left] of a.threads) {
    const right = b.threads.get(key);
    if (
      right === undefined ||
      left.runtimeMode !== right.runtimeMode ||
      left.interactionMode !== right.interactionMode ||
      left.waiting !== right.waiting ||
      left.snoozed !== right.snoozed ||
      left.pinned !== right.pinned ||
      left.canSnooze !== right.canSnooze
    )
      return false;
  }
  return true;
}
