/**
 * One server action a tap starts (start a thread, reload a mock): pending within the tap, one
 * run per start, the failure in the server's words with Retry, and the result once it answers.
 */
export type AgendaActionState =
  | { readonly phase: "idle" }
  | { readonly phase: "pending" }
  | { readonly phase: "failed"; readonly reason: string }
  | { readonly phase: "done"; readonly result: string };
export type AgendaActionEvent =
  | { readonly type: "start" }
  | { readonly type: "retry" }
  | { readonly type: "done"; readonly result: string }
  | { readonly type: "failed"; readonly reason: string };

export const actionIdle: AgendaActionState = { phase: "idle" };

/** `run` is true when the caller performs the call; a second start while pending runs nothing. */
export function agendaAction(
  state: AgendaActionState,
  event: AgendaActionEvent,
): { readonly state: AgendaActionState; readonly run: boolean } {
  switch (event.type) {
    case "start":
      return state.phase === "idle" || state.phase === "done"
        ? { state: { phase: "pending" }, run: true }
        : { state, run: false };
    case "retry":
      return state.phase === "failed"
        ? { state: { phase: "pending" }, run: true }
        : { state, run: false };
    case "done":
      return state.phase === "pending"
        ? { state: { phase: "done", result: event.result }, run: false }
        : { state, run: false };
    case "failed":
      return state.phase === "pending"
        ? { state: { phase: "failed", reason: event.reason }, run: false }
        : { state, run: false };
  }
}
