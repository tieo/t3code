import {
  resolvePendingUserInputAnswer,
  type PendingUserInputDraftAnswer,
} from "@t3tools/client-runtime/state/pending-user-input";
import { seedUserInputDraftAnswers } from "@t3tools/client-runtime/state/thread-requests";

import { readOptionLabel } from "./zen.logic";
import { zenCardView, zenRequestState, type ZenMachine } from "./zenMachine";

/** The word after "Next:": the question's own header, else the first two words of its text. */
const nextWord = (header: string, question: string) =>
  (header.trim().length > 0 ? header : question).trim().split(/\s+/).slice(0, 2).join(" ");

const NO_DRAFTS: Record<string, PendingUserInputDraftAnswer> = {};

export interface ZenQuestionNav {
  readonly requestId: string;
  readonly questions: ReadonlyArray<{
    readonly id: string;
    readonly multiSelect: boolean;
    /** The value each option sends, in the order the card numbers them. */
    readonly values: ReadonlyArray<string>;
    readonly options: ReadonlyArray<{ readonly recommended: boolean }>;
    readonly answered: boolean;
  }>;
  /** The open question: the one he moved to, else the first still unanswered. */
  readonly active: number;
  /** The short ask of the question that follows the open one; null when none does. */
  readonly next: string | null;
}

/** The questions the keys act on, or null when the card in view has no question to answer now. */
export function zenQuestionNav(
  machine: ZenMachine,
  stored: Readonly<Record<string, number>>,
): ZenQuestionNav | null {
  const thread = machine.card.thread;
  const section = zenCardView(machine).active;
  if (thread === null || section?.kind !== "question" || section.ended !== null) return null;
  const userInput = section.userInput;
  if (userInput.responseCapability === "not_resumable") return null;
  const state = zenRequestState(machine, thread, section.requestId);
  if (state.fixed || state.sending) return null;
  const drafts = seedUserInputDraftAnswers(
    userInput.questions,
    machine.drafts[section.requestId] ?? NO_DRAFTS,
  );
  const questions = userInput.questions.map((question) => ({
    id: question.id,
    multiSelect: question.multiSelect,
    values: question.options.map((option) => option.value ?? option.label),
    options: question.options.map((option) => ({
      recommended: readOptionLabel(option.label).recommended,
    })),
    answered: resolvePendingUserInputAnswer(question, drafts[question.id]) !== null,
  }));
  if (questions.length === 0) return null;
  const firstOpen = questions.findIndex((question) => !question.answered);
  const chosen = stored[section.requestId] ?? (firstOpen === -1 ? questions.length - 1 : firstOpen);
  const active = Math.min(questions.length - 1, Math.max(0, chosen));
  const following = userInput.questions[active + 1];
  return {
    requestId: section.requestId,
    questions,
    active,
    next: following === undefined ? null : nextWord(following.header, following.question),
  };
}
