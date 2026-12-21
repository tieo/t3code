import type { AgendaSectionIdV3 } from "@t3tools/client-runtime/state/agenda-v3";
import { useSyncExternalStore } from "react";

/** What the Agenda keeps while its list and an opened item come and go: scope, search and paging survive Back. */
type AgendaUi = {
  readonly project: string | null;
  readonly query: string;
  readonly loaded: Readonly<Partial<Record<AgendaSectionIdV3, number>>>;
  readonly later: readonly string[];
};
let state: AgendaUi = { project: null, query: "", loaded: {}, later: [] };
const listeners = new Set<() => void>();
function set(next: AgendaUi) {
  state = next;
  for (const listener of listeners) listener();
}

export const agendaUi = {
  get: () => state,
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => void listeners.delete(listener);
  },
  setProject: (project: string | null) => set({ ...state, project, loaded: {} }),
  setQuery: (query: string) => set({ ...state, query, loaded: {} }),
  loadMore: (section: AgendaSectionIdV3, size: number) =>
    set({
      ...state,
      loaded: { ...state.loaded, [section]: (state.loaded[section] ?? size) + size },
    }),
  toggleLater: (key: string) =>
    set({
      ...state,
      later: state.later.includes(key)
        ? state.later.filter((item) => item !== key)
        : [...state.later, key],
    }),
  reset: () => set({ project: null, query: "", loaded: {}, later: [] }),
};

export const useAgendaUi = () => useSyncExternalStore(agendaUi.subscribe, agendaUi.get);
