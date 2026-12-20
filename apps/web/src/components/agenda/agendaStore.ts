import type { AgendaScopeV3, AgendaSectionIdV3 } from "@t3tools/client-runtime/state/agenda-v3";
import { create } from "zustand";

type AgendaState = {
  open: boolean;
  /** Null until the user picks one; the open chat decides the default. */
  scope: AgendaScopeV3 | null;
  opener: HTMLElement | null;
  host: string | null;
  query: string | null;
  /** The key of the row open in the stream. */
  opened: string | null;
  /** Keys moved to the end of the queue with Later, oldest first. */
  later: readonly string[];
  loaded: Partial<Record<AgendaSectionIdV3, number>>;
  pendingCallToggle: boolean;
};

export const useAgenda = create<AgendaState>(() => ({
  open: false,
  scope: null,
  opener: null,
  host: null,
  query: null,
  opened: null,
  later: [],
  loaded: {},
  pendingCallToggle: false,
}));

export function closeAgenda() {
  const { opener } = useAgenda.getState();
  useAgenda.setState({ open: false, opener: null, opened: null, pendingCallToggle: false });
  opener?.focus({ preventScroll: true });
}
function openAgenda(opener: HTMLElement | null = null) {
  useAgenda.setState({ open: true, opener, host: null, query: null, opened: null });
}
export function toggleAgenda(opener: HTMLElement | null = null) {
  if (useAgenda.getState().open) return closeAgenda();
  openAgenda(opener);
}
export function requestAgendaCallToggle() {
  if (useAgenda.getState().open) {
    useAgenda.setState({ pendingCallToggle: true });
    return;
  }
  useAgenda.setState({
    open: true,
    opener: null,
    host: null,
    query: null,
    opened: null,
    pendingCallToggle: true,
  });
}
export function consumeAgendaCallToggle() {
  useAgenda.setState({ pendingCallToggle: false });
}
export function setAgendaScope(scope: AgendaScopeV3) {
  useAgenda.setState({ scope, loaded: {}, host: null });
}
export function openAgendaItem(opened: string | null) {
  useAgenda.setState({ opened });
}
export function laterAgendaItem(key: string) {
  useAgenda.setState((s) => ({ later: [...s.later.filter((k) => k !== key), key] }));
}
export function loadMoreAgenda(section: AgendaSectionIdV3, shown: number, page = 50) {
  useAgenda.setState((s) => ({ loaded: { ...s.loaded, [section]: shown + page } }));
}
