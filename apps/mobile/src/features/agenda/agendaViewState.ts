import type { AgendaSectionIdV3 } from "@t3tools/client-runtime/state/agenda-v3";
import { useSyncExternalStore } from "react";

type View = {
  readonly project: string | null;
  readonly loaded: Readonly<Partial<Record<AgendaSectionIdV3, number>>>;
  /** The host the Agenda is filtered to, shared by the list and the items. */
  readonly host: string | null;
  readonly later: readonly string[];
};

let view: View = { project: null, loaded: {}, host: null, later: [] };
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
  selectFilter: (host: string | null, project: string | null) =>
    set({ ...view, host, project, loaded: {} }),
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

export function useAgendaViewState() {
  return useSyncExternalStore(agendaViewState.subscribe, agendaViewState.snapshot);
}
