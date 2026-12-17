import type { AgendaScopeV3, AgendaSectionIdV3 } from "@t3tools/client-runtime/state/agendaV3";
import { create } from "zustand";

export type AgendaFailure = "mic_denied" | "unreachable" | "voice_unavailable" | "dropped";
/** The conversation with the assistant, as the voice engine reports it. */
export type AgendaCall =
  | { readonly phase: "idle" }
  | {
      readonly phase: "live";
      readonly paused: boolean;
      readonly typing: boolean;
      readonly subject: string;
      readonly position: { readonly n: number; readonly of: number } | null;
    }
  | {
      readonly phase: "failed";
      readonly failure: AgendaFailure;
      /** The source's own words. */
      readonly words: string;
      readonly retrying: boolean;
    };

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
  call: AgendaCall;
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
  call: { phase: "idle" },
}));

export function closeAgenda() {
  const { opener } = useAgenda.getState();
  useAgenda.setState({ open: false, opener: null, opened: null });
  opener?.focus({ preventScroll: true });
}
export function openAgenda(opener: HTMLElement | null = null) {
  useAgenda.setState({ open: true, opener, host: null, query: null, opened: null });
}
export function toggleAgenda(opener: HTMLElement | null = null) {
  if (useAgenda.getState().open) return closeAgenda();
  openAgenda(opener);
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
/** The voice engine reports its state here; the screen draws only what it is told. */
export function setAgendaCall(call: AgendaCall) {
  useAgenda.setState({ call });
}
