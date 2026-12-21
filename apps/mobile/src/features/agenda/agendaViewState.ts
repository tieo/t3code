import type { AgendaScopeV3, AgendaSectionIdV3 } from "@t3tools/client-runtime/state/agenda-v3";
import { useSyncExternalStore } from "react";

type View = {
  /** Null until the user picks; the open chat then decides, This project with a chat open. */
  readonly scope: AgendaScopeV3 | null;
  readonly loaded: Readonly<Partial<Record<AgendaSectionIdV3, number>>>;
  /** The host the Agenda is filtered to, shared by the list and the items. */
  readonly host: string | null;
  readonly later: readonly string[];
};

let view: View = { scope: null, loaded: {}, host: null, later: [] };
const listeners = new Set<() => void>();
const set = (next: View) => {
  view = next;
  for (const listener of listeners) listener();
};

export const agendaViewState = {
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  snapshot: () => view,
  /** Selecting a scope resets what "n more" had loaded, so the list starts at the top. */
  select: (scope: AgendaScopeV3) => set({ ...view, scope, loaded: {} }),
  selectHost: (host: string | null) => set({ ...view, host, loaded: {} }),
  toggleLater: (key: string) =>
    set({
      ...view,
      later: view.later.includes(key)
        ? view.later.filter((item) => item !== key)
        : [...view.later, key],
    }),
  loadMore: (section: AgendaSectionIdV3, count: number) =>
    set({ ...view, loaded: { ...view.loaded, [section]: count } }),
};

/** The scope and loaded pages both Agenda screens share, so a scope picked in an item shows in the list. */
export function useAgendaViewState() {
  return useSyncExternalStore(agendaViewState.subscribe, agendaViewState.snapshot);
}
