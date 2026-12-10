import type { PendingUserInputDraftAnswer } from "@t3tools/client-runtime/state/pending-user-input";
import type { ThreadUserInputQuestion } from "@t3tools/client-runtime/state/thread-requests";
import type { ZenItem } from "@t3tools/client-runtime/state/zen-queue";

import { zenDigestQuestions, zenDigestReply, type ZenDigestQuestion } from "./zenDigest.logic";
import { zenCardView } from "./zenMachine";
import type { ZenQuestionNav } from "./zenQuestionNav";
import {
  dispatchZen,
  giveZenSent,
  setZenDigestPick,
  useZenStore,
  type ZenStoreState,
} from "./zenStore";

/** The digest's questions as the card's question block draws them; a pick's value is its label. */
export function zenDigestAsQuestions(
  questions: ReadonlyArray<ZenDigestQuestion>,
): ReadonlyArray<ThreadUserInputQuestion> {
  return questions.map(
    (question) =>
      ({
        id: question.id,
        header: question.short,
        question: question.ask,
        multiSelect: false,
        options: question.choices.map((choice) => ({
          // The mark readOptionLabel reads to star an option; it is never shown as text.
          // oxlint-disable-next-line t3code/no-untranslated-copy -- a machine marker, not copy
          label: choice.recommended ? `${choice.label} (Recommended)` : choice.label,
          value: choice.label,
          description: choice.detail ?? "",
        })),
      }) as ThreadUserInputQuestion,
  );
}

export function zenDigestDrafts(
  picks: Readonly<Record<string, string>>,
): Record<string, PendingUserInputDraftAnswer> {
  return Object.fromEntries(
    Object.entries(picks).map(([id, label]) => [id, { selectedOptionValues: [label] }]),
  );
}

/** What goes out for a pick: the reply, then the note he had typed in the reply box, if any. */
export function zenDigestSendText(reply: string, note: string): string {
  const typed = note.trim();
  return typed.length === 0 ? reply : `${reply}\n\n${typed}`;
}

/** Sends his picks as one reply to the thread, as the card's reply box would. */
export function zenSendDigestDecision(
  item: ZenItem,
  questions: ReadonlyArray<ZenDigestQuestion>,
  picks: Readonly<Record<string, string>>,
) {
  const reply = zenDigestReply(questions, picks);
  if (reply.length === 0) return;
  // His typed note goes out with the pick, never overwritten by it.
  const machine = useZenStore.getState().machine;
  const text = zenDigestSendText(reply, machine.dock[zenCardView(machine).dockKey] ?? "");
  giveZenSent({
    item,
    kind: "answer",
    lines: questions.map((question) => ({
      question: question.ask,
      answer: picks[question.id] ?? "",
      choices: question.choices.map((choice) => choice.label),
    })),
    at: null,
  });
  dispatchZen({ type: "dock-text", text });
  dispatchZen({ type: "dock-send" });
}

/** His choice on one question. A lone question goes out at once; several wait for one send. */
export function zenPickDigestChoice(
  item: ZenItem,
  questions: ReadonlyArray<ZenDigestQuestion>,
  questionId: string,
  label: string,
) {
  setZenDigestPick(
    item.key,
    questions.map((question) => question.id),
    questionId,
    label,
  );
  if (questions.length === 1) zenSendDigestDecision(item, questions, { [questionId]: label });
}

/** The questions the keys act on for a card whose digest asks them, or null. */
export function zenDigestNav(state: ZenStoreState): (ZenQuestionNav & { item: ZenItem }) | null {
  const item = state.machine.view.current;
  if (item === null || state.machine.card.sections.length > 0) return null;
  const questions = zenDigestQuestions(item.digest);
  if (questions.length === 0) return null;
  const picked = state.digestPicks[item.key];
  const picks = picked?.picks ?? {};
  const firstOpen = questions.findIndex((question) => picks[question.id] === undefined);
  const active = Math.min(
    questions.length - 1,
    Math.max(0, picked?.active ?? (firstOpen === -1 ? questions.length - 1 : firstOpen)),
  );
  return {
    item,
    requestId: item.key,
    questions: questions.map((question) => ({
      id: question.id,
      multiSelect: false,
      values: question.choices.map((choice) => choice.label),
      options: question.choices.map((choice) => ({ recommended: choice.recommended })),
      answered: picks[question.id] !== undefined,
    })),
    active,
    next: questions[active + 1]?.short ?? null,
  };
}

/** Done marks a card to read; a card that asks questions is answered, never marked done. */
export function zenDoneOffered(doneAvailable: boolean, decisionQuestions: number): boolean {
  return doneAvailable && decisionQuestions === 0;
}
