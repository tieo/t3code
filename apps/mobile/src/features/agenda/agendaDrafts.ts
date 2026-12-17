import type { DraftComposerAttachment } from "../../lib/composerImages";
import {
  answerComposeMessage,
  answerFlow,
  answerFlowStart,
  type AnswerFlowEffect,
  type AnswerFlowEvent,
  type AnswerFlowState,
} from "@t3tools/client-runtime/state/agenda-answer-flow";

export type AgendaAnswerTarget = {
  readonly environmentId: string;
  readonly threadId: string;
  readonly labels: ReadonlyMap<string, string>;
  /** Starts the message when the decision asks several questions, naming the one answered. */
  readonly prefix?: string;
};
export type AgendaAnswerPost = (input: {
  readonly target: AgendaAnswerTarget;
  readonly text: string;
  readonly attachments: readonly DraftComposerAttachment[];
}) => Promise<void>;

type Entry = {
  state: AnswerFlowState;
  target: AgendaAnswerTarget;
  files: Map<string, DraftComposerAttachment>;
  timer: ReturnType<typeof setTimeout> | null;
};

/**
 * One answer draft per Agenda item, held outside the screens so a draft, a pick and a running
 * Undo survive Back from the item, and the post happens when the Undo window ends wherever the
 * user is by then.
 */
export function createAgendaDrafts(deps: {
  readonly post: AgendaAnswerPost;
  readonly now?: () => number;
}) {
  const now = deps.now ?? Date.now;
  const entries = new Map<string, Entry>();
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };

  function schedule(key: string, entry: Entry) {
    if (entry.timer !== null) clearTimeout(entry.timer);
    entry.timer = null;
    if (entry.state.phase !== "undoable") return;
    const wait = Math.max(0, entry.state.deadline - now());
    entry.timer = setTimeout(() => {
      entry.timer = null;
      dispatch(key, { type: "tick", now: now() });
    }, wait);
  }

  function post(key: string, entry: Entry, effect: AnswerFlowEffect) {
    const composed = answerComposeMessage(entry.target.labels, effect.pick, effect.note);
    const text = composed === null ? null : `${entry.target.prefix ?? ""}${composed}`;
    if (text === null) {
      dispatch(key, { type: "failed", reason: "Nothing to send" });
      return;
    }
    const attachments = effect.attachments.flatMap((id) => {
      const file = entry.files.get(id);
      return file === undefined ? [] : [file];
    });
    deps
      .post({ target: entry.target, text, attachments })
      .then(() => dispatch(key, { type: "posted" }))
      .catch((error: unknown) =>
        dispatch(key, {
          type: "failed",
          reason:
            error instanceof Error && error.message ? error.message : "The message was not sent",
        }),
      );
  }

  function dispatch(key: string, event: AnswerFlowEvent) {
    const entry = entries.get(key);
    if (!entry) return;
    const step = answerFlow(entry.state, event);
    if (step.state === entry.state && !step.effect) return;
    entry.state = step.state;
    schedule(key, entry);
    notify();
    if (step.effect) post(key, entry, step.effect);
  }

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    /** The item's draft; created on first sight with its option ids. */
    ensure(key: string, optionIds: readonly string[], target: AgendaAnswerTarget) {
      const held = entries.get(key);
      if (held) return held.state;
      const entry: Entry = {
        state: answerFlowStart(optionIds),
        target,
        files: new Map(),
        timer: null,
      };
      entries.set(key, entry);
      return entry.state;
    },
    get: (key: string) => entries.get(key)?.state,
    dispatch,
    attach(key: string, id: string, file: DraftComposerAttachment) {
      const entry = entries.get(key);
      if (!entry) return;
      entry.files.set(id, file);
      dispatch(key, { type: "attach", id });
    },
    detach(key: string, id: string) {
      entries.get(key)?.files.delete(id);
      dispatch(key, { type: "detach", id });
    },
    files: (key: string) => entries.get(key)?.files ?? new Map<string, DraftComposerAttachment>(),
    /** Drops a finished draft so a row that returns starts clean. */
    forget(key: string) {
      const entry = entries.get(key);
      if (entry?.timer) clearTimeout(entry.timer);
      entries.delete(key);
      notify();
    },
  };
}
export type AgendaDrafts = ReturnType<typeof createAgendaDrafts>;
