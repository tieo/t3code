import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { AttentionCard } from "@t3tools/client-runtime/state/attention-deck";
import { filterVisibleThreadListThreads } from "@t3tools/client-runtime/state/thread-list";
import { createStore } from "zustand/vanilla";

type SidebarFilter = NonNullable<Parameters<typeof filterVisibleThreadListThreads>[1]>;

export const desktopCardsStore = createStore<{
  open: boolean;
  filter: SidebarFilter;
}>(() => ({ open: false, filter: {} }));

export function filterDesktopCards(
  cards: readonly AttentionCard[],
  filter: SidebarFilter,
): AttentionCard[] {
  const shells = filterVisibleThreadListThreads(
    cards.map((card) => card.thread),
    filter,
  );
  const keys = new Set(
    shells.map((thread) =>
      scopedThreadKey({ environmentId: thread.environmentId, threadId: thread.id }),
    ),
  );
  return cards.filter((card) => keys.has(scopedThreadKey(card)));
}
