import { lastQuestionSentence } from "./agendaV3.ts";
import type { AtomCommandResult } from "./runtime.ts";
import type {
  AgendaAnsweredCursor,
  AgendaAnsweredDecision,
  AgendaAnsweredPage,
} from "@t3tools/contracts/infoItems";
import type { AgendaAssistantScan } from "@t3tools/contracts/agendaAssistant";

export type AgendaAnsweredList = {
  readonly items: readonly AgendaAnsweredDecision[];
  /** Null once the last page is in. */
  readonly next: AgendaAnsweredCursor | null;
  readonly loaded: boolean;
};

export const emptyAgendaAnsweredList: AgendaAnsweredList = {
  items: [],
  next: null,
  loaded: false,
};

/** What the answered list shows: its entries and whether a page is in flight or failed. */
export type AgendaAnsweredView = {
  readonly list: AgendaAnsweredList;
  readonly phase: "loading" | "idle" | "failed";
};

export const loadingAgendaAnswered: AgendaAnsweredView = {
  list: emptyAgendaAnsweredList,
  phase: "loading",
};

/** The view once a page read for `from` has answered: the page appended, or the failure with the entries kept. */
export function settleAgendaAnswered<E>(
  from: AgendaAnsweredList,
  result: AtomCommandResult<AgendaAnsweredPage, E>,
): AgendaAnsweredView {
  return result._tag === "Success"
    ? { list: appendAgendaAnsweredPage(from, result.value), phase: "idle" }
    : { list: from, phase: "failed" };
}

/** Appends a page after the entries held, dropping any a later page repeats. */
export function appendAgendaAnsweredPage(
  list: AgendaAnsweredList,
  page: AgendaAnsweredPage,
): AgendaAnsweredList {
  const known = new Set(list.items.map((item) => item.id));
  return {
    items: [...list.items, ...page.items.filter((item) => !known.has(item.id))],
    next: page.next,
    loaded: true,
  };
}

export type AgendaAnsweredQuestionView = {
  readonly id: string;
  readonly number: number;
  readonly subject: string;
  /** The label of the option picked; null when unanswered or the answer named no option. */
  readonly picked: string | null;
  readonly answered: boolean;
};

export type AgendaAnsweredEntryView = {
  readonly id: string;
  readonly threadId: AgendaAnsweredDecision["threadId"];
  readonly title: string | null;
  readonly answeredAt: string;
  readonly questions: readonly AgendaAnsweredQuestionView[];
};

export function agendaAnsweredEntryView(entry: AgendaAnsweredDecision): AgendaAnsweredEntryView {
  return {
    id: entry.id,
    threadId: entry.threadId,
    title: entry.title,
    answeredAt: entry.at,
    questions: entry.questions.map((question, index) => {
      const optionId = question.answer?.optionId ?? null;
      const label =
        optionId === null
          ? null
          : (question.options.find((option) => option.id === optionId)?.label ?? null);
      return {
        id: question.id,
        number: index + 1,
        subject: lastQuestionSentence(question.text),
        picked: label,
        answered: question.answer !== null,
      };
    }),
  };
}

export type AgendaScanProgress = {
  readonly state: AgendaAssistantScan["state"];
  /** 0 to 1; null while the scan has queued nothing to measure against. */
  readonly fraction: number | null;
  readonly read: number;
  readonly passes: number;
  readonly failed: number;
  readonly changed: number;
  readonly reason: string | null;
};

export function agendaScanProgress(scan: AgendaAssistantScan): AgendaScanProgress {
  return {
    state: scan.state,
    fraction:
      scan.state === "done"
        ? 1
        : scan.passes === 0
          ? null
          : Math.min(1, (scan.read + scan.failed) / scan.passes),
    read: scan.read,
    passes: scan.passes,
    failed: scan.failed,
    changed: scan.changed,
    reason: scan.reason,
  };
}
