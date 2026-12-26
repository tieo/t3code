import {
  UNDO_WINDOW_MS,
  answerFlow,
  answerFlowStart,
  type AnswerFlowEffect,
  type AnswerFlowEvent,
  type AnswerFlowState,
} from "@t3tools/client-runtime/state/agenda-answer-flow";
import { create } from "zustand";

export type AnswerPost = (
  effect: AnswerFlowEffect,
) => Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }>;

/** One answer draft per decision, kept while the user moves between items so an Undo window never loses the post. */
export const useAnswers = create<{ flows: Readonly<Record<string, AnswerFlowState>> }>(() => ({
  flows: {},
}));

export function answerFlowFor(key: string, options: readonly string[]) {
  const found = useAnswers.getState().flows[key];
  return found && found.options.join("\n") === options.join("\n")
    ? found
    : answerFlowStart(options);
}

export function dispatchAnswer(
  key: string,
  options: readonly string[],
  event: AnswerFlowEvent,
  post: AnswerPost,
) {
  const before = answerFlowFor(key, options);
  const { state, effect } = answerFlow(before, event);
  useAnswers.setState((s) => ({ flows: { ...s.flows, [key]: state } }));
  if (event.type === "send" && state.phase === "undoable") {
    setTimeout(
      () => dispatchAnswer(key, options, { type: "tick", now: Date.now() }, post),
      UNDO_WINDOW_MS + 20,
    );
  }
  if (effect) {
    void post(effect).then((result) =>
      dispatchAnswer(
        key,
        options,
        result.ok ? { type: "posted" } : { type: "failed", reason: result.reason },
        post,
      ),
    );
  }
}

export function resetAnswers() {
  useAnswers.setState({ flows: {} });
}

export type AnswerImage = {
  readonly id: string;
  readonly name: string;
  readonly dataUrl: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
};
/** Pictures attached to each answer draft, kept with the draft. */
export const useAnswerImages = create<{ images: Readonly<Record<string, readonly AnswerImage[]>> }>(
  () => ({ images: {} }),
);
export function setAnswerImages(
  key: string,
  update: (images: readonly AnswerImage[]) => readonly AnswerImage[],
) {
  useAnswerImages.setState((s) => ({
    images: { ...s.images, [key]: update(s.images[key] ?? []) },
  }));
}
