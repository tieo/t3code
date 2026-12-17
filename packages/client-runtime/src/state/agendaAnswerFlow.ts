/**
 * The decision dock's answer as one function of state and event. Picking never
 * sends; Send shows as sent at once and keeps a 5 s Undo before the choice
 * posts as a chat message into the deciding thread; a failed post reopens the
 * decision with pick and note intact.
 */
export const UNDO_WINDOW_MS = 5000;
export const ANSWER_NOTE_LIMIT = 4000;

type Draft = {
  readonly pick: string | null;
  readonly note: string;
  readonly attachments: readonly string[];
  /** The option ids a pick may name. */
  readonly options: readonly string[];
};
export type AnswerFlowState = Draft &
  (
    | { readonly phase: "draft" }
    | { readonly phase: "undoable"; readonly deadline: number }
    | { readonly phase: "posting" }
    | { readonly phase: "failed"; readonly failure: string }
    | { readonly phase: "done" }
  );
export type AnswerFlowEvent =
  | { readonly type: "pick"; readonly optionId: string }
  | { readonly type: "note"; readonly text: string }
  | { readonly type: "attach"; readonly id: string }
  | { readonly type: "detach"; readonly id: string }
  | { readonly type: "send"; readonly now: number }
  | { readonly type: "undo"; readonly now: number }
  | { readonly type: "tick"; readonly now: number }
  | { readonly type: "posted" }
  | { readonly type: "failed"; readonly reason: string }
  | { readonly type: "retry" };
export type AnswerFlowEffect = {
  readonly type: "post";
  readonly pick: string | null;
  readonly note: string;
  readonly attachments: readonly string[];
};

export function answerFlowStart(options: readonly string[]): AnswerFlowState {
  return { phase: "draft", pick: null, note: "", attachments: [], options };
}

const sendable = (draft: Draft) =>
  (draft.pick !== null || draft.note.trim() !== "") && draft.note.length <= ANSWER_NOTE_LIMIT;

function posting(state: AnswerFlowState): {
  state: AnswerFlowState;
  effect?: AnswerFlowEffect;
} {
  const { pick, note, attachments, options } = state;
  return {
    state: { phase: "posting", pick, note, attachments, options },
    effect: { type: "post", pick, note, attachments },
  };
}

export function answerFlow(
  state: AnswerFlowState,
  event: AnswerFlowEvent,
): { state: AnswerFlowState; effect?: AnswerFlowEffect } {
  const editable = state.phase === "draft" || state.phase === "failed";
  switch (event.type) {
    case "pick":
      if (!editable || !state.options.includes(event.optionId)) return { state };
      return { state: { ...state, pick: state.pick === event.optionId ? null : event.optionId } };
    case "note":
      return editable ? { state: { ...state, note: event.text } } : { state };
    case "attach":
      return editable && !state.attachments.includes(event.id)
        ? { state: { ...state, attachments: [...state.attachments, event.id] } }
        : { state };
    case "detach":
      return editable
        ? { state: { ...state, attachments: state.attachments.filter((id) => id !== event.id) } }
        : { state };
    case "send":
      if (state.phase === "failed") return sendable(state) ? posting(state) : { state };
      if (state.phase !== "draft" || !sendable(state)) return { state };
      return { state: { ...state, phase: "undoable", deadline: event.now + UNDO_WINDOW_MS } };
    case "undo":
    case "tick":
      if (state.phase !== "undoable") return { state };
      if (event.now >= state.deadline) return posting(state);
      return event.type === "undo"
        ? {
            state: {
              phase: "draft",
              pick: state.pick,
              note: state.note,
              attachments: state.attachments,
              options: state.options,
            },
          }
        : { state };
    case "posted":
      return state.phase === "posting"
        ? {
            state: {
              phase: "done",
              pick: state.pick,
              note: state.note,
              attachments: state.attachments,
              options: state.options,
            },
          }
        : { state };
    case "failed":
      return state.phase === "posting"
        ? { state: { ...state, phase: "failed", failure: event.reason } }
        : { state };
    case "retry":
      return state.phase === "failed" && sendable(state) ? posting(state) : { state };
  }
}

export function answerUndoRemainingMs(state: AnswerFlowState, now: number) {
  return state.phase === "undoable" ? Math.max(0, state.deadline - now) : 0;
}

/** The chat message an answer posts: the picked option's label, then the note. Null when there is nothing to say. */
export function answerComposeMessage(
  labels: ReadonlyMap<string, string>,
  pick: string | null,
  note: string,
) {
  const label = pick === null ? null : (labels.get(pick) ?? undefined);
  if (label === undefined) return null;
  const parts = [label, note.trim()].filter((part): part is string => !!part);
  return parts.length ? parts.join("\n\n") : null;
}
