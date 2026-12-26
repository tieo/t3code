import {
  agendaAction,
  type AgendaActionEvent,
  type AgendaActionState,
} from "@t3tools/client-runtime/state/agenda-stage-v3";
import { useSyncExternalStore } from "react";

const IDLE: AgendaActionState = { phase: "idle" };

/**
 * The state of each server action an Agenda tap starts, by key: pending within the tap, one
 * run per start, the failure in the server's words with Retry. Results are thread ids or empty.
 */
export function createAgendaActions() {
  const states = new Map<string, AgendaActionState>();
  const listeners = new Set<() => void>();
  const set = (key: string, state: AgendaActionState) => {
    states.set(key, state);
    for (const listener of listeners) listener();
  };
  function step(key: string, event: AgendaActionEvent, perform: () => Promise<string>) {
    const { state, run } = agendaAction(states.get(key) ?? IDLE, event);
    if (state !== (states.get(key) ?? IDLE)) set(key, state);
    if (!run) return;
    perform().then(
      (result) => step(key, { type: "done", result }, perform),
      (error: unknown) =>
        step(
          key,
          {
            type: "failed",
            reason: error instanceof Error && error.message ? error.message : "It did not work",
          },
          perform,
        ),
    );
  }
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    get: (key: string) => states.get(key) ?? IDLE,
    start: (key: string, perform: () => Promise<string>) => step(key, { type: "start" }, perform),
    retry: (key: string, perform: () => Promise<string>) => step(key, { type: "retry" }, perform),
    /** The server now shows the result itself, or the user dismissed the failure. */
    clear(key: string) {
      states.delete(key);
      for (const listener of listeners) listener();
    },
  };
}

export type AgendaServerActions = {
  /** Starts the thread bound to a request and answers its id; asking twice answers the same thread. */
  readonly startRequestThread: (input: {
    readonly environmentId: string;
    readonly itemId: string;
  }) => Promise<string>;
  /** Asks the server to read one option's mock again. */
  readonly retryDecisionMock: (input: {
    readonly environmentId: string;
    readonly itemId: string;
    readonly questionId: string;
    readonly optionId: string;
  }) => Promise<void>;
};

export const agendaActions = createAgendaActions();

export function useAgendaAction(key: string) {
  return useSyncExternalStore(agendaActions.subscribe, () => agendaActions.get(key));
}
