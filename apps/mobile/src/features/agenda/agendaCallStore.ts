import {
  agendaCall,
  agendaCallStart,
  type AgendaCallEvent,
  type AgendaCallState,
} from "@t3tools/client-runtime/state/agenda-stage-v3";
import { useSyncExternalStore } from "react";
import { startAgendaConversation } from "./agendaConversation";

let call: AgendaCallState = agendaCallStart();
const listeners = new Set<() => void>();

function dispatch(event: AgendaCallEvent) {
  const next = agendaCall(call, event).state;
  if (next === call) return;
  call = next;
  for (const listener of listeners) listener();
}

function connect(onFailure: (cause: AgendaCallFailure, words: string) => void) {
  void startAgendaConversation().then((result) => {
    if (result.ok) dispatch({ type: "connected" });
    else onFailure(result.cause, result.words);
  });
}
type AgendaCallFailure = Extract<AgendaCallState, { phase: "failed" }>["cause"];

/** The one conversation, shared by the list's orb and every item's call row. */
export const agendaCallStore = {
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  snapshot: () => call,
  dispatch,
  start() {
    if (call.phase !== "idle") return;
    void startAgendaConversation().then((result) => {
      if (result.ok) dispatch({ type: "start" });
      else dispatch({ type: "fail", cause: result.cause, words: result.words });
    });
  },
  retry() {
    dispatch({ type: "retry" });
    if (call.phase === "failed" && call.pending) {
      connect((cause, words) => dispatch({ type: "fail", cause, words }));
    }
  },
  /** The system's microphone setting changed; the call starts by itself once access is on. */
  allowed() {
    dispatch({ type: "allowed" });
  },
};

export function useAgendaCall() {
  return useSyncExternalStore(agendaCallStore.subscribe, agendaCallStore.snapshot);
}
