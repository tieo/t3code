export type ApplyRoute = "in_place" | "fallback";
export type ApplyMode = "after_turn" | "now";

export interface PendingApplyBarInput {
  readonly pendingCount: number;
  readonly turnRunning: boolean;
  /** The apply the server holds for this thread, if any. */
  readonly armed: ApplyMode | null;
  /** The server is writing now. */
  readonly applying: boolean;
  readonly refusal: PendingApplyRefusal | null;
}

export type PendingApplyRefusal =
  | { readonly kind: "turn_started" }
  | { readonly kind: "conflict" }
  | { readonly kind: "over_budget"; readonly bytes: number; readonly budget: number }
  | { readonly kind: "failed" };

export type PendingApplyBarView =
  | { readonly kind: "hidden" }
  | { readonly kind: "apply" }
  | { readonly kind: "choose" }
  | { readonly kind: "armed"; readonly mode: ApplyMode }
  | { readonly kind: "applying" }
  | { readonly kind: "refused"; readonly refusal: PendingApplyRefusal };

/** One state per input: with nothing pending and nothing armed the bar is gone; a turn running offers both actions. */
export function pendingApplyBarView(input: PendingApplyBarInput): PendingApplyBarView {
  if (input.applying) return { kind: "applying" };
  if (input.armed !== null) return { kind: "armed", mode: input.armed };
  if (input.refusal !== null) return { kind: "refused", refusal: input.refusal };
  if (input.pendingCount === 0) return { kind: "hidden" };
  return { kind: input.turnRunning ? "choose" : "apply" };
}
