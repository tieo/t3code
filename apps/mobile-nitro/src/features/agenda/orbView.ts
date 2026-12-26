import type { CallFailureKind, CallState } from "@t3tools/client-runtime/conversation/callMachine";

/** What the orb shows, read from the call driver's phase and nothing else. */
export type OrbView =
  | { readonly kind: "idle" }
  | {
      readonly kind: "live";
      readonly paused: boolean;
      readonly typing: boolean;
      readonly pending: boolean;
    }
  | { readonly kind: "failed"; readonly reason: CallFailureKind; readonly message: string };

export function orbViewOf(state: Pick<CallState, "phase" | "failure">): OrbView {
  switch (state.phase) {
    case "idle":
    case "ended":
      return { kind: "idle" };
    case "failed":
      return {
        kind: "failed",
        reason: state.failure?.kind ?? "call_dropped",
        message: state.failure?.message ?? "",
      };
    case "paused":
      return { kind: "live", paused: true, typing: false, pending: false };
    case "typing":
      return { kind: "live", paused: false, typing: true, pending: false };
    case "starting":
      return { kind: "live", paused: false, typing: false, pending: true };
    default:
      return { kind: "live", paused: false, typing: false, pending: false };
  }
}
