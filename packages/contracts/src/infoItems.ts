import { ChatAttachment, PROVIDER_SEND_TURN_MAX_ATTACHMENTS } from "./chatAttachment.ts";
import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  EnvironmentId,
  MessageId,
  ProjectId,
  NonBlankString,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ProviderInstanceId } from "./providerInstance.ts";
import { AgendaRemoteBlocker, OpenItemId } from "./orchestratorMcp.ts";

/**
 * Info items: what an agent tells the user through `tell_user`, and what T3 keeps for the user
 * itself. Every item but a provider limit belongs to a session. A result or failure lands on the
 * request it answers (`about`); a decision or an action waits until the user has done it; a
 * status is the session's one current state, replaced by its next.
 */
export const InfoItemId = TrimmedNonEmptyString.pipe(Schema.brand("InfoItemId"));
export type InfoItemId = typeof InfoItemId.Type;

/** What an agent may send. A sign-in is T3's own: it comes from `request_secret`. */
export const TellUserKind = Schema.Literals(["result", "failure", "decide", "act", "status"]);
export type TellUserKind = typeof TellUserKind.Type;

/** `secret`: a sign-in card that lapsed unanswered, kept until it is answered, retried, dismissed or its session ends. */
export const InfoItemKind = Schema.Literals([...TellUserKind.literals, "secret"]);
export type InfoItemKind = typeof InfoItemKind.Type;

/** `phone`: the user does the act on their phone; the calling session ends it, the user may only dismiss it. */
export const InfoItemStep = Schema.Literals(["phone"]);
export type InfoItemStep = typeof InfoItemStep.Type;

/** `known`: a fact a system reports (a usage reset, a scheduled run). `estimate`: a guess. */
export const InfoItemEtaKind = Schema.Literals(["known", "estimate"]);
export type InfoItemEtaKind = typeof InfoItemEtaKind.Type;

/** stored: on the server. delivered: a client has it. seen: on screen long enough. done: acted on. */
export const InfoItemState = Schema.Literals(["stored", "delivered", "seen", "done"]);
export type InfoItemState = typeof InfoItemState.Type;

/** agent: a `tell_user` call. inferred: the shadow check read it from a turn's last message. t3: T3's own data. */
export const InfoItemSource = Schema.Literals(["agent", "inferred", "t3"]);
export type InfoItemSource = typeof InfoItemSource.Type;

/** The stored mock of one option: a sandboxed page of its thread, with a thumbnail when a browser could draw one. */
export const DecisionMockReady = Schema.Struct({
  attachmentId: Schema.String,
  title: Schema.String,
  bytes: Schema.Number,
  height: Schema.optional(Schema.Number),
  thumbnailAttachmentId: Schema.optional(Schema.String),
});
/** A mock the server could not store: what the session wrote, and why, in the source's words. */
export const DecisionMockMissing = Schema.Struct({ missing: Schema.String, reason: Schema.String });
export const DecisionMock = Schema.Union([DecisionMockReady, DecisionMockMissing]);
export type DecisionMock = typeof DecisionMock.Type;
export const DecisionMocksByOption = Schema.Record(Schema.String, DecisionMock);

const ZenContext = NonBlankString.check(Schema.isMaxLength(300));

/** Whether a link is a web page a client may open on a tap; private addresses included. */
export const isWebUrl = (value: string): boolean =>
  URL.canParse(value) && ["http:", "https:"].includes(new URL(value).protocol);

export const InfoItemEtaChange = Schema.Struct({
  eta: IsoDateTime,
  etaKind: InfoItemEtaKind,
  at: IsoDateTime,
});
export type InfoItemEtaChange = typeof InfoItemEtaChange.Type;

/** An unanswered decision this old shows as old: nothing removes it but the user or its agent. */
export const INFO_ITEM_OLD_AFTER_DAYS = 7;

/** A status whose eta passed this long ago is withdrawn: its session never ended it. */
export const INFO_ITEM_STATUS_STALE_HOURS = 24;

/** Who took a card away: `user`, `operator` (the CLI), `thread:<id>`, `link:<id>`, or `t3:<reason>`. */
export const InfoItemWithdrawal = Schema.Struct({
  by: Schema.String,
  at: IsoDateTime,
});
export type InfoItemWithdrawal = typeof InfoItemWithdrawal.Type;

export const InfoItem = Schema.Struct({
  itemId: InfoItemId,
  kind: InfoItemKind,
  text: Schema.String,
  source: InfoItemSource,
  threadId: Schema.NullOr(ThreadId),
  about: Schema.optional(OpenItemId),
  zenContext: Schema.optional(ZenContext),
  sourceImages: Schema.optional(
    Schema.Array(
      Schema.Struct({
        contextId: Schema.String,
        attachmentId: Schema.String,
      }),
    ),
  ),
  key: Schema.optional(Schema.String),
  options: Schema.optional(Schema.Array(Schema.String)),
  url: Schema.optional(Schema.String),
  step: Schema.optional(InfoItemStep),
  eta: Schema.optional(IsoDateTime),
  etaKind: Schema.optional(InfoItemEtaKind),
  /** Earlier etas of this key, oldest first, so a slip shows. */
  etaHistory: Schema.optional(Schema.Array(InfoItemEtaChange)),
  /** Earlier items of this key, newest first, each with the eta it had. */
  earlier: Schema.optional(
    Schema.Array(
      Schema.Struct({
        kind: InfoItemKind,
        text: Schema.String,
        at: IsoDateTime,
        eta: Schema.optional(IsoDateTime),
        etaKind: Schema.optional(InfoItemEtaKind),
      }),
    ),
  ),
  state: InfoItemState,
  createdAt: IsoDateTime,
  deliveredAt: Schema.optional(IsoDateTime),
  seenAt: Schema.optional(IsoDateTime),
  doneAt: Schema.optional(IsoDateTime),
  /** The option the user picked on a decision. */
  answer: Schema.optional(Schema.String),
  /** A decision nobody answered for `INFO_ITEM_OLD_AFTER_DAYS` days: shown as old, never removed. */
  old: Schema.optional(Schema.Boolean),
  /** Set only on a card read from history: the live list holds no withdrawn card. */
  withdrawn: Schema.optional(InfoItemWithdrawal),
});
export type InfoItem = typeof InfoItem.Type;

/** A thread whose latest turn ended without telling the user anything. */
export const InfoTurnEnd = Schema.Struct({
  threadId: ThreadId,
  endedAt: IsoDateTime,
  /** The start of the turn's last message, quoted on the request card. */
  lastMessage: Schema.String,
});
export type InfoTurnEnd = typeof InfoTurnEnd.Type;

export const InfoItemsListResult = Schema.Struct({
  items: Schema.Array(InfoItem),
  turnEnds: Schema.Array(InfoTurnEnd),
});
export type InfoItemsListResult = typeof InfoItemsListResult.Type;

/**
 * What a client's live stream carries: the whole list once, then only what changed, so a new
 * item costs one item on the wire, not the list. A reconnect starts with a snapshot again.
 */
export const InfoItemsLiveEvent = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("snapshot"),
    items: Schema.Array(InfoItem),
    turnEnds: Schema.Array(InfoTurnEnd),
  }),
  Schema.Struct({
    kind: Schema.Literal("delta"),
    upserted: Schema.Array(InfoItem),
    removed: Schema.Array(InfoItemId),
    /** The whole turn-end list when it changed; absent when it did not. */
    turnEnds: Schema.optional(Schema.Array(InfoTurnEnd)),
  }),
]);
export type InfoItemsLiveEvent = typeof InfoItemsLiveEvent.Type;

/** Folds a live event into the list a client holds. */
export function applyInfoItemsEvent(
  current: InfoItemsListResult | undefined,
  event: InfoItemsLiveEvent,
): InfoItemsListResult {
  if (event.kind === "snapshot") return { items: event.items, turnEnds: event.turnEnds };
  const base = current ?? { items: [], turnEnds: [] };
  const replaced = new Set([...event.removed, ...event.upserted.map((item) => item.itemId)]);
  return {
    items: [...event.upserted, ...base.items.filter((item) => !replaced.has(item.itemId))],
    turnEnds: event.turnEnds ?? base.turnEnds,
  };
}
export class InfoItemsError extends Schema.TaggedError<InfoItemsError>()("InfoItemsError", {
  message: Schema.String,
}) {}

// Readers opt in to kinds their page decoder accepts.
export const AgendaSubscribeInput = Schema.Struct({
  includeLapsedSecrets: Schema.optional(Schema.Boolean),
  includeHeldRuns: Schema.optional(Schema.Boolean),
  includeAnswers: Schema.optional(Schema.Boolean),
});
export type AgendaSubscribeInput = typeof AgendaSubscribeInput.Type;
export const AgendaQuote = Schema.Struct({
  threadId: ThreadId,
  messageId: MessageId,
  start: Schema.Number,
  end: Schema.Number,
});
export type AgendaQuote = typeof AgendaQuote.Type;

/**
 * `claimed`: the working session says it is done. `unverified`, `failing`, `deferred`: it says the
 * line was never seen working, fails, or is put off; the item stays in the works.
 */
export const AgendaLineStatus = Schema.Literals([
  "open",
  "claimed",
  "unverified",
  "failing",
  "deferred",
  "met",
  "rejected",
  "waived",
]);
export type AgendaLineStatus = typeof AgendaLineStatus.Type;

export const AgendaLine = Schema.Struct({
  id: Schema.Number,
  quote: Schema.String,
  status: AgendaLineStatus,
  statusAt: IsoDateTime,
  source: Schema.NullOr(AgendaQuote),
  evidence: Schema.Array(
    Schema.Struct({
      kind: Schema.Literals(["check", "receipt", "statement"]),
      text: Schema.String,
      at: IsoDateTime,
      source: Schema.NullOr(AgendaQuote),
    }),
  ),
});
export type AgendaLine = typeof AgendaLine.Type;

export const AgendaDecisionOption = Schema.Struct({
  /** Stable across re-reads: the option's place in its message. */
  id: Schema.String,
  label: Schema.String,
  /** Certainty in percent, 0 to 100, as written ("Recommended, 80 %"); null when unstated. */
  recommended: Schema.optional(Schema.Struct({ certainty: Schema.NullOr(Schema.Number) })),
  mock: Schema.optional(Schema.Struct({ href: Schema.String, quote: AgendaQuote })),
});
export type AgendaDecisionOption = typeof AgendaDecisionOption.Type;

/** One question of a deciding message, with the options it offered when it asked. */
export const AgendaDecisionQuestion = Schema.Struct({
  /** Stable: the question's place in its message. */
  id: Schema.String,
  text: Schema.String,
  quote: AgendaQuote,
  /** "ended" when a later message withdrew or overtook it. */
  state: Schema.Literals(["open", "answered", "acted", "ended"]),
  options: Schema.Array(AgendaDecisionOption),
  /**
   * The user's answer: the option it picks, if it names one, his words and when he sent them. On
   * an open question it settled only part of it.
   */
  answer: Schema.NullOr(
    Schema.Struct({
      optionId: Schema.NullOr(Schema.String),
      quote: Schema.NullOr(AgendaQuote),
      at: IsoDateTime,
    }),
  ),
});
export type AgendaDecisionQuestion = typeof AgendaDecisionQuestion.Type;

export const AgendaItem = Schema.Struct({
  remoteBlocker: Schema.optional(AgendaRemoteBlocker),
  id: Schema.String,
  kind: Schema.Literals([
    "request",
    "decide",
    "act",
    "result",
    "failure",
    "status",
    "secret",
    "held",
    "answer",
  ]),
  cardState: Schema.optional(InfoItemState),
  eta: Schema.optional(IsoDateTime),
  etaKind: Schema.optional(InfoItemEtaKind),
  text: Schema.String,
  at: IsoDateTime,
  threadId: Schema.NullOr(ThreadId),
  projectId: Schema.NullOr(ProjectId),
  title: Schema.NullOr(Schema.String),
  options: Schema.NullOr(Schema.Array(Schema.String)),
  url: Schema.NullOr(Schema.String),
  step: Schema.NullOr(InfoItemStep),
  visuals: Schema.Array(
    Schema.Struct({ attachmentId: Schema.String, title: Schema.String, height: Schema.Number }),
  ),
  jobState: Schema.NullOr(Schema.Literals(["running", "exited", "failed", "lost", "timed_out"])),
  exitCode: Schema.NullOr(Schema.Number),
  deliveryFailures: Schema.NullOr(Schema.Number),
  requestState: Schema.NullOr(Schema.Literals(["open", "closed", "missing"])),
  progressAt: Schema.NullOr(IsoDateTime),
  waitUntil: Schema.NullOr(IsoDateTime),
  sourceRevision: Schema.NullOr(Schema.Number),
  original: Schema.NullOr(Schema.String),
  requestId: Schema.NullOr(OpenItemId),
  requestThreadId: Schema.NullOr(ThreadId),
  messageId: Schema.NullOr(MessageId),
  context: Schema.NullOr(Schema.String),
  progress: Schema.NullOr(Schema.String),
  waitingFor: Schema.NullOr(Schema.String),
  // Request tracking: absent where the assistant does not own the entry.
  /** Each time the user asked for this request, oldest first. */
  asks: Schema.optional(Schema.Array(Schema.Struct({ at: IsoDateTime, quote: AgendaQuote }))),
  lines: Schema.optional(Schema.Array(AgendaLine)),
  /** Set when no line moved for 48 hours; waitUntil/waitingFor carry a wait instead. */
  stalledSince: Schema.optional(Schema.NullOr(IsoDateTime)),
  reopened: Schema.optional(Schema.Number),
  /** `promised`: the agent said it would do this, unasked; only its own "done" settles it. */
  origin: Schema.optional(Schema.Literals(["asked", "promised"])),
  decisionState: Schema.optional(Schema.Literals(["open", "answered", "acted"])),
  /**
   * On decide and act rows: the questions one message asked, in its order, numbered from 1 by
   * the client; the row stays while any is open.
   */
  decisionQuestions: Schema.optional(Schema.Array(AgendaDecisionQuestion)),
  /** The Agenda section the server puts the row in; the client renders it as given. */
  section: Schema.optional(Schema.Literals(["needs_you", "in_the_works", "blocked", "answers"])),
  /** Rank within the section, lower first; the page comes sorted by it. */
  priority: Schema.optional(Schema.Number),
  state: Schema.optional(Schema.Literals(["needs_user", "in_progress", "blocked", "done"])),
  blockedOn: Schema.optional(
    Schema.Struct({
      kind: Schema.Literals(["user", "session", "external", "job"]),
      /** A thread id or job id where there is one. */
      ref: Schema.NullOr(Schema.String),
      label: Schema.String,
      quote: Schema.NullOr(AgendaQuote),
    }),
  ),
  /** The thread doing the work, which can differ from the thread where he asked. */
  ownerThreadId: Schema.optional(ThreadId),
  /**
   * The estimate of a request in progress or blocked. The client shows `at`, or "no ETA" /
   * "overdue since <since>", and never computes a time.
   */
  etaState: Schema.optional(
    Schema.Struct({
      at: Schema.NullOr(IsoDateTime),
      status: Schema.Literals(["stated", "overdue", "asked", "none"]),
      since: Schema.NullOr(IsoDateTime),
      quote: Schema.NullOr(AgendaQuote),
    }),
  ),
  /** Per option id: its mock, stored on the server that hosts the deciding thread. */
  decisionMocks: Schema.optional(DecisionMocksByOption),
  /**
   * On kind "answer": the message that answers and the question it answers; `question` is null on
   * a finding that answers none of his questions. The row's `text` is the answer's quoted words and
   * `questionText` the question's, null where the question's words were not kept.
   */
  answer: Schema.optional(
    Schema.Struct({
      message: AgendaQuote,
      question: Schema.NullOr(AgendaQuote),
      questionText: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  ),
});
export type AgendaItem = typeof AgendaItem.Type;

export const AgendaPage = Schema.Struct({
  sequence: Schema.Number,
  reset: Schema.Boolean,
  complete: Schema.Boolean,
  items: Schema.Array(AgendaItem),
  removed: Schema.Array(Schema.String),
  /** Stored messages the request assistant has not read yet. */
  assistantBacklog: Schema.optional(Schema.Number),
});
export type AgendaPage = typeof AgendaPage.Type;

/** Dismisses an answer row, or with `dismissed: false` brings a dismissed one back. */
export const AgendaAnswerDismissInput = Schema.Struct({
  id: Schema.String,
  dismissed: Schema.Boolean,
});
export type AgendaAnswerDismissInput = typeof AgendaAnswerDismissInput.Type;

const AGENDA_ANSWERED_MAX_PAGE = 100;
export const AgendaAnsweredCursor = Schema.Struct({ at: IsoDateTime, id: Schema.String });
export type AgendaAnsweredCursor = typeof AgendaAnsweredCursor.Type;

/** The decisions the user answered, newest answer first, a page after `before`. */
export const AgendaAnsweredInput = Schema.Struct({
  before: Schema.optional(AgendaAnsweredCursor),
  limit: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: AGENDA_ANSWERED_MAX_PAGE })),
  ),
});
export type AgendaAnsweredInput = typeof AgendaAnsweredInput.Type;

/** One deciding message with at least one answered question; the Agenda row id it had. */
export const AgendaAnsweredDecision = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literals(["decide", "act"]),
  threadId: ThreadId,
  projectId: Schema.NullOr(ProjectId),
  title: Schema.NullOr(Schema.String),
  /** When the question was asked. */
  askedAt: IsoDateTime,
  /** The latest answer among its questions, the order of the list. */
  at: IsoDateTime,
  questions: Schema.Array(AgendaDecisionQuestion),
});
export type AgendaAnsweredDecision = typeof AgendaAnsweredDecision.Type;

export const AgendaAnsweredPage = Schema.Struct({
  items: Schema.Array(AgendaAnsweredDecision),
  /** Pass as `before` for the next page; null on the last. */
  next: Schema.NullOr(AgendaAnsweredCursor),
});
export type AgendaAnsweredPage = typeof AgendaAnsweredPage.Type;

export const AgendaSourceInput = Schema.Struct({
  sourceRevision: Schema.NullOr(Schema.Number),
  requestId: OpenItemId,
  threadId: ThreadId,
  messageId: MessageId,
});
export type AgendaSourceInput = typeof AgendaSourceInput.Type;

/**
 * Starts the one thread of a request. Its first message quotes the request's asks, read from the
 * assistant's store, and the request is bound to it: the row's `ownerThreadId` is the new thread.
 * A second call returns that thread.
 */
export const AgendaStartRequestThreadInput = Schema.Struct({
  /** The `id` of the request's Agenda row. */
  itemId: TrimmedNonEmptyString,
  /** Default: the project of the thread where the request was asked. */
  projectId: Schema.optional(ProjectId),
  /** Default: the project's default provider instance. */
  provider: Schema.optional(ProviderInstanceId),
  /** Default: the project's default model. */
  model: Schema.optional(TrimmedNonEmptyString),
});
export type AgendaStartRequestThreadInput = typeof AgendaStartRequestThreadInput.Type;

export const AgendaStartRequestThreadResult = Schema.Struct({
  threadId: ThreadId,
  /** False when the request already had its thread. */
  created: Schema.Boolean,
});
export type AgendaStartRequestThreadResult = typeof AgendaStartRequestThreadResult.Type;

/** Reruns the mock ingest of one option of a decide entry, whose recorded link is read again. */
export const AgendaRetryDecisionMockInput = Schema.Struct({
  /** The decide row's `id`. */
  itemId: Schema.String,
  /** The question of the row that offers the option, as `decisionQuestions[].id`. */
  questionId: Schema.String,
  optionId: Schema.String,
});
export type AgendaRetryDecisionMockInput = typeof AgendaRetryDecisionMockInput.Type;

export const AgendaRetryDecisionMockResult = Schema.Struct({
  itemId: Schema.String,
  optionId: Schema.String,
  /** Ready, or missing with the reason in the source's words. */
  mock: DecisionMock,
});
export type AgendaRetryDecisionMockResult = typeof AgendaRetryDecisionMockResult.Type;

/** The full text of the message that answers an `answer` row, which the page carries only as a quote. */
export const AgendaAnswerTextInput = Schema.Struct({ threadId: ThreadId, messageId: MessageId });
export type AgendaAnswerTextInput = typeof AgendaAnswerTextInput.Type;

export const AgendaAnswerTextResult = Schema.Struct({
  text: Schema.String,
  /** True when the message was longer than the 20,000 characters returned. */
  truncated: Schema.Boolean,
});
export type AgendaAnswerTextResult = typeof AgendaAnswerTextResult.Type;

export const AgendaCandidateScope = Schema.Struct({
  environmentId: EnvironmentId,
  projectId: Schema.NullOr(ProjectId),
  threadId: Schema.NullOr(ThreadId),
});
const AgendaCandidateRef = Schema.Struct({
  environmentId: EnvironmentId,
  projectId: ProjectId,
  threadId: ThreadId,
  messageId: MessageId,
  sequence: Schema.Int,
  start: Schema.Int,
  extractorVersion: Schema.Int,
});
export type AgendaCandidateRef = typeof AgendaCandidateRef.Type;
const AgendaCandidateCursor = Schema.Struct({
  ...AgendaCandidateRef.fields,
  window: AgendaCandidateScope,
});
export const AgendaCandidateRead = Schema.Struct({
  scope: AgendaCandidateScope,
  after: Schema.optional(AgendaCandidateCursor),
  targetAfter: Schema.optional(OpenItemId),
  metadataOnly: Schema.optional(Schema.Boolean),
  ref: Schema.optional(AgendaCandidateRef),
});
export type AgendaCandidateRead = typeof AgendaCandidateRead.Type;
const AgendaCandidate = Schema.Struct({
  ref: AgendaCandidateRef,
  threadTitle: Schema.String,
  kind: Schema.Literals(["request", "instruction", "promise"]),
  version: Schema.Int,
  state: Schema.Literals(["pending", "created", "attached", "dismissed"]),
  target: Schema.NullOr(OpenItemId),
  at: IsoDateTime,
});
export const AgendaCandidatePage = Schema.Struct({
  items: Schema.Array(AgendaCandidate),
  next: Schema.NullOr(AgendaCandidateCursor),
  source: Schema.NullOr(Schema.String),
  targetNext: Schema.NullOr(OpenItemId),
  linkedText: Schema.NullOr(Schema.String),
  targets: Schema.Array(Schema.Struct({ itemId: OpenItemId, text: Schema.String })),
});
export type AgendaCandidatePage = typeof AgendaCandidatePage.Type;
export const AgendaCandidateDecision = Schema.Struct({
  ref: AgendaCandidateRef,
  version: Schema.Int,
  action: Schema.Literals(["attach", "create", "dismiss", "undo", "drop-created"]),
  target: Schema.optional(OpenItemId),
});
export type AgendaCandidateDecision = typeof AgendaCandidateDecision.Type;
export const AgendaCandidateReceipt = Schema.Struct({
  version: Schema.Int,
  target: Schema.NullOr(OpenItemId),
});
export type AgendaCandidateReceipt = typeof AgendaCandidateReceipt.Type;
