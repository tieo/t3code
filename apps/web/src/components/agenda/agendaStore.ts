import type { AgendaSectionIdV3 } from "@t3tools/client-runtime/state/agenda-v3";
import { create } from "zustand";

type AgendaState = {
  open: boolean;
  assistant: boolean;
  drafts: ReadonlyMap<string, string>;
  project: string | null;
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
  assistant: false,
  drafts: new Map(),
  project: null,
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
  useAgenda.setState({
    open: false,
    assistant: false,
    opener: null,
    opened: null,
    pendingCallToggle: false,
  });
  opener?.focus({ preventScroll: true });
}
function openAgenda(opener: HTMLElement | null = null) {
  useAgenda.setState({ open: true, assistant: false, opener, query: null, opened: null });
}
export function toggleAgenda(opener: HTMLElement | null = null) {
  if (useAgenda.getState().open && !useAgenda.getState().assistant) return closeAgenda();
  openAgenda(opener);
}
export function toggleAssistant(opener: HTMLElement) {
  if (useAgenda.getState().assistant) return closeAgenda();
  useAgenda.setState({ open: true, assistant: true, opener, pendingCallToggle: false });
}
export function requestAgendaCallToggle() {
  if (useAgenda.getState().open) {
    useAgenda.setState({ pendingCallToggle: true });
    return;
  }
  useAgenda.setState({
    open: true,
    assistant: true,
    opener: null,
    query: null,
    opened: null,
    pendingCallToggle: true,
  });
}
export function consumeAgendaCallToggle() {
  useAgenda.setState({ pendingCallToggle: false });
}
export function setAgendaFilter(host: string | null, project: string | null) {
  useAgenda.setState({ host, project, loaded: {}, opened: null });
}
export function openAgendaItem(opened: string | null) {
  useAgenda.setState({ opened });
}
export function toggleAgendaLater(key: string, next: string | null) {
  useAgenda.setState((s) =>
    s.later.includes(key)
      ? { later: s.later.filter((k) => k !== key) }
      : { later: [...s.later, key], opened: next },
  );
}
export function loadMoreAgenda(section: AgendaSectionIdV3, shown: number, page = 50) {
  useAgenda.setState((s) => ({ loaded: { ...s.loaded, [section]: shown + page } }));
}
