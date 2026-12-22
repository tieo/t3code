import {
  CommandId,
  MessageId,
  type AgendaConversationAnswerInput,
  type AgendaConversationFocusInput,
  type AgendaConversationItem,
  type AgendaConversationReadInput,
  type AgendaConversationReportInput,
  type AgendaItem,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import { fileCodeguardReport } from "../../../agenda/CodeguardReport.ts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as Notices from "../../../agenda/Notices.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import { isAssistantThread } from "../../../orchestration-v2/workspaceAssistant.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

/** The assistant reads items aloud, so a text longer than this is cut where a sentence can end. */
const SPOKEN_TEXT_LENGTH = 700;
const DEFAULT_ITEMS = 40;

const failure = (code: OrchestratorMcpFailure["code"], message: string) =>
  new OrchestratorMcpFailure({ code, message });

const storageFailure = (error: Notices.InfoItemsStorageError | Notices.InfoItemRefusedError) =>
  failure(
    error._tag === "InfoItemRefusedError" ? "invalid_request" : "orchestration_error",
    error.message,
  );

/** Only the workspace assistant speaks for the user, so only its threads may use these tools. */
const requireAssistant = Effect.gen(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (scope.thread === undefined || !isAssistantThread(scope.thread.threadId)) {
    return yield* failure(
      "capability_denied",
      "Only the workspace assistant's conversation may read or answer the user's Agenda.",
    );
  }
});

const cut = (text: string) => {
  if (text.length <= SPOKEN_TEXT_LENGTH) return text;
  const head = text.slice(0, SPOKEN_TEXT_LENGTH);
  const end = Math.max(head.lastIndexOf(". "), head.lastIndexOf("\n"));
  return (end > 200 ? head.slice(0, end + 1) : head) + " ...";
};

const waitsOnUser = (item: AgendaItem) => {
  // The server decided the section of every row of the assistant's store.
  if (item.section !== undefined) return item.section === "needs_you";
  if (item.kind === "secret" || item.kind === "answer") return false;
  if (item.kind === "decide")
    return item.decisionState === undefined || item.decisionState === "open";
  if (item.requestState === "closed") return false;
  if (item.cardState === "done") return false;
  return (
    item.kind === "act" ||
    item.kind === "request" ||
    item.kind === "failure" ||
    item.kind === "result"
  );
};

const kindOrder: Record<string, number> = { decide: 0, act: 1, failure: 2, result: 3, request: 4 };

const readAgenda = Effect.fn("Agenda.conversation.read")(function* () {
  const infos = yield* Notices.Notices;
  const pages = yield* infos.subscribeAgenda().pipe(
    Stream.takeUntil((page) => page.complete),
    Stream.runCollect,
    Effect.mapError(storageFailure),
  );
  const items = new Map<string, AgendaItem>();
  for (const page of pages) for (const item of page.items) items.set(item.id, item);
  return [...items.values()];
});

/**
 * The open questions of a decision. A row whose options were stored before questions existed
 * answers by place: "1" is its first option.
 */
const questionsOf = (item: AgendaItem) =>
  item.decisionQuestions !== undefined
    ? item.decisionQuestions
        .filter((question) => question.state === "open")
        .map((question) => ({
          id: question.id,
          text: question.text,
          options: question.options.map((option) => ({
            id: option.id,
            label: option.label,
            ...(option.recommended === undefined
              ? {}
              : { certainty: option.recommended.certainty }),
          })),
        }))
    : [
        {
          id: item.id,
          text: item.text,
          options: (item.options ?? []).map((label, index) => ({ id: String(index + 1), label })),
        },
      ];

const project = (item: AgendaItem): AgendaConversationItem => ({
  itemId: item.id as AgendaConversationItem["itemId"],
  kind: item.kind === "secret" || item.kind === "answer" ? "status" : item.kind,
  threadId: item.threadId,
  title: item.title,
  text: cut(item.text),
  at: item.at,
  ...(item.decisionState === undefined ? {} : { decisionState: item.decisionState }),
  ...(item.kind === "decide" ? { questions: questionsOf(item) } : {}),
});

/** Coverage registry: sessions the assistant has actually examined stop listing as unchecked. */
const markChecked = Effect.fn("Agenda.conversation.markChecked")(function* (
  threadIds: ReadonlyArray<string>,
) {
  const sql = yield* SqlClient.SqlClient;
  const at = DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis));
  for (const threadId of threadIds) {
    yield* sql`INSERT INTO agenda_codeguard_checked(thread_id, checked_at)
      VALUES (${threadId}, ${at})
      ON CONFLICT(thread_id) DO UPDATE SET checked_at=excluded.checked_at`;
  }
});

export const agendaConversationRead = Effect.fn("Agenda.conversation.readItems")(function* (
  input: AgendaConversationReadInput,
) {
  yield* requireAssistant;
  const waiting = (yield* readAgenda())
    .filter(waitsOnUser)
    .toSorted(
      (a, b) => (kindOrder[a.kind] ?? 9) - (kindOrder[b.kind] ?? 9) || a.at.localeCompare(b.at),
    );
  yield* markChecked(
    waiting.flatMap((item) => (item.threadId === null ? [] : [item.threadId])),
  ).pipe(Effect.orElseSucceed(() => undefined));
  return {
    items: waiting.slice(0, input.limit ?? DEFAULT_ITEMS).map(project),
    total: waiting.length,
  };
});

/** An option's words as the user would say them: a markdown link reads as its text. */
const spoken = (label: string) => label.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1");

/**
 * A decision of the assistant's store is answered where it was asked: the user's words go into the
 * deciding thread as his chat message, and the assistant reads the answer from there on its next
 * pass. The command and message ids come from the row, so a repeated call sends once.
 */
export const agendaConversationAnswer = Effect.fn("Agenda.conversation.answer")(function* (
  input: AgendaConversationAnswerInput,
) {
  yield* requireAssistant;
  if ((input.optionId === undefined) === (input.reply === undefined)) {
    return yield* failure(
      "invalid_request",
      "Answer with optionId or with reply, not both or neither.",
    );
  }
  const engine = yield* Orchestrator.OrchestratorV2;
  const item = (yield* readAgenda()).find((row) => row.id === input.itemId);
  if (item === undefined || (item.kind !== "decide" && item.kind !== "act") || !waitsOnUser(item)) {
    return yield* failure("invalid_request", `No open decision has the id ${input.itemId}.`);
  }
  if (item.threadId === null) {
    return yield* failure("invalid_request", "This item has no deciding thread to answer in.");
  }
  const deciding = item.threadId;
  const open = questionsOf(item);
  if (input.questionId === undefined && open.length > 1) {
    return yield* failure(
      "invalid_request",
      "This decision has several open questions. Pass the questionId of the one he answered.",
    );
  }
  const question =
    input.questionId === undefined
      ? open[0]
      : open.find((candidate) => candidate.id === input.questionId);
  if (question === undefined) {
    return yield* failure(
      "invalid_request",
      input.questionId === undefined
        ? "This decision has no open question."
        : `${input.questionId} is not an open question of this item. Read the Agenda again for its question ids.`,
    );
  }
  let words: string;
  if (input.optionId !== undefined) {
    const option = question.options.find((candidate) => candidate.id === input.optionId);
    if (option === undefined) {
      return yield* failure(
        "invalid_request",
        `${input.optionId} is not an option of this question. Read the Agenda again for its option ids.`,
      );
    }
    words = [spoken(option.label), input.note].filter((part) => part !== undefined).join("\n");
  } else {
    words = input.reply!;
  }
  // A message that answers one of several questions says which, so the reader of the thread
  // can tell it from the others still open.
  if (open.length > 1) words = `Re: ${question.text}\n${words}`;
  const key = open.length > 1 ? `${item.id}:${question.id}` : item.id;
  yield* engine
    .dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`server:agenda-answer:${key}`),
      threadId: deciding,
      messageId: MessageId.make(`message:agenda-answer:${key}`),
      text: words,
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "user",
      creationSource: "server",
    })
    .pipe(
      Effect.timeout("30 seconds"),
      Effect.mapError(() =>
        failure(
          "orchestration_error",
          "The answer did not reach the deciding thread. Nothing was sent; try again.",
        ),
      ),
    );
  return { itemId: input.itemId, threadId: deciding, words };
});

export const agendaConversationFocus = Effect.fn("Agenda.conversation.focus")(function* (
  input: AgendaConversationFocusInput,
) {
  yield* requireAssistant;
  return {
    itemId: input.itemId,
    position: input.position ?? null,
    total: input.total ?? null,
    title: input.title ?? null,
  };
});

export const agendaConversationReport = Effect.fn("Agenda.conversation.report")(function* (
  input: AgendaConversationReportInput,
) {
  yield* requireAssistant;
  const filed = yield* fileCodeguardReport({
    kind: input.kind,
    threadId: input.threadId,
    summary: input.summary,
    evidence: input.evidence,
  }).pipe(
    Effect.mapError((error) =>
      failure("orchestration_error", `Could not file the Codeguard report: ${String(error.cause)}`),
    ),
  );
  if (input.threadId !== undefined) {
    yield* markChecked([input.threadId]).pipe(Effect.orElseSucceed(() => undefined));
  }
  return { path: filed.path, at: filed.at };
});
