import * as Schema from "effect/Schema";
import { NonNegativeInt, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { SessionEditorError, SessionEditorOperation } from "./sessionEditor.ts";

/** WebSocket methods of the editor's armed apply ("after this turn" / "now"). */
export const SESSION_EDITOR_PENDING_METHODS = {
  sessionEditorArmApply: "sessionEditor.armApply",
  sessionEditorDisarmApply: "sessionEditor.disarmApply",
  sessionEditorGetPendingApply: "sessionEditor.getPendingApply",
} as const;

/** Where an apply writes: the provider's own history file, or a new provider session seeded from the edited conversation. */
export const SessionEditorRoute = Schema.Literals(["in_place", "fallback"]);
export type SessionEditorRoute = typeof SessionEditorRoute.Type;

export const SessionEditorApplyMode = Schema.Literals(["after_turn", "now"]);
export type SessionEditorApplyMode = typeof SessionEditorApplyMode.Type;

export const SessionEditorArmApplyInput = Schema.Struct({
  threadId: ThreadId,
  mode: SessionEditorApplyMode,
  /** The revision the editor read the changes at. */
  revision: Schema.String,
  operations: Schema.Array(SessionEditorOperation),
});
export type SessionEditorArmApplyInput = typeof SessionEditorArmApplyInput.Type;

export const SessionEditorArmApplyResult = Schema.Struct({
  armId: TrimmedNonEmptyString,
  /** The apply already ran, because no turn was running. */
  fired: Schema.Boolean,
  waitingForTurn: Schema.Boolean,
  /** Set when the apply was refused; the changes stay armed as refused. */
  refusedReason: Schema.NullOr(Schema.String),
});
export type SessionEditorArmApplyResult = typeof SessionEditorArmApplyResult.Type;

export const SessionEditorDisarmApplyInput = Schema.Struct({ threadId: ThreadId });
export type SessionEditorDisarmApplyInput = typeof SessionEditorDisarmApplyInput.Type;

export const SessionEditorDisarmApplyResult = Schema.Struct({ disarmed: Schema.Boolean });
export type SessionEditorDisarmApplyResult = typeof SessionEditorDisarmApplyResult.Type;

export const SessionEditorGetPendingApplyInput = Schema.Struct({ threadId: ThreadId });
export type SessionEditorGetPendingApplyInput = typeof SessionEditorGetPendingApplyInput.Type;

export const SessionEditorPendingApply = Schema.Struct({
  armId: TrimmedNonEmptyString,
  mode: SessionEditorApplyMode,
  state: Schema.Literals(["armed", "firing", "refused"]),
  reason: Schema.NullOr(Schema.String),
  operationCount: NonNegativeInt,
  armedAt: NonNegativeInt,
});
export type SessionEditorPendingApply = typeof SessionEditorPendingApply.Type;

export const SessionEditorGetPendingApplyResult = Schema.Struct({
  pending: Schema.NullOr(SessionEditorPendingApply),
  route: SessionEditorRoute,
  turnRunning: Schema.Boolean,
});
export type SessionEditorGetPendingApplyResult = typeof SessionEditorGetPendingApplyResult.Type;

export { SessionEditorError };
