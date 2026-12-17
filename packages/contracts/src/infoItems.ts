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
import { AgendaRemoteBlocker, OpenItemId, openItemWaitUntilInstant } from "./orchestratorMcp.ts";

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

/** The longest text an item may carry, in code points: a card shows it whole. */
const INFO_ITEM_TEXT_LIMIT = 500;
const INFO_ITEM_OPTION_LIMIT = 80;
const INFO_ITEM_MAX_OPTIONS = 6;
const keyPattern = /^[A-Za-z0-9][A-Za-z0-9:._/@-]{0,79}$/;

const ZenContext = NonBlankString.check(Schema.isMaxLength(300));

export const TellUserInput = Schema.Struct({
  kind: TellUserKind.annotate({
    description:
      "result: work finished. failure: it did not work. decide: the user must choose (needs `options`). act: the user must do something (needs `url`). status: what this session is doing now, with `eta`.",
  }),
  text: NonBlankString.check(Schema.isMaxLength(4_000)).annotate({
    description: `What the user needs to know, standing alone, at most ${INFO_ITEM_TEXT_LIMIT} characters.`,
  }),
  zenContext: Schema.optional(
    ZenContext.annotate({
      description:
        "For a decision, show what each option changes with a concrete example per line in option order. For results or failures, name the question or goal only when worth reading.",
    }),
  ),
  about: Schema.optional(
    OpenItemId.annotate({ description: "The open item (`open-item:…`) this answers." }),
  ),
  key: Schema.optional(
    Schema.String.annotate({
      description: "Any kind: a newer card with the same key replaces the older (`check:nightly`).",
    }),
  ),
  ended: Schema.optional(
    Schema.Boolean.annotate({
      description: "With `key` or `itemId`: withdraws that card. A status needs neither.",
    }),
  ),
  itemId: Schema.optional(
    InfoItemId.annotate({
      description: "With ended:true: the card to withdraw.",
    }),
  ),
  eta: Schema.optional(
    Schema.String.annotate({ description: "ISO time the status or work is expected to end." }),
  ),
  etaKind: Schema.optional(
    InfoItemEtaKind.annotate({
      description: "known: a system reported it. estimate (default): your guess.",
    }),
  ),
  options: Schema.optional(
    Schema.Array(Schema.String).annotate({
      description: "decide only: 2 to 6 short choices, the recommended one first.",
    }),
  ),
  url: Schema.optional(
    Schema.String.annotate({ description: "act: the page where the user acts. Others: a link." }),
  ),
  step: Schema.optional(
    InfoItemStep.annotate({
      description:
        "act: phone when the user does it on their phone (a form_ask_page link). No Done: `key` with ended:true, your next tell_user other than decide, or its eta ends it.",
    }),
  ),
});
export type TellUserInput = typeof TellUserInput.Type;

const codePoints = (value: string) => Array.from(value).length;

/** Whether a link is a web page a client may open on a tap; private addresses included. */
export const isWebUrl = (value: string): boolean =>
  URL.canParse(value) && ["http:", "https:"].includes(new URL(value).protocol);

/**
 * Why a `tell_user` call is refused, or null when it is well formed. Checks that span fields live
 * here rather than in the schema, so an agent gets one sentence it can act on.
 */
export function tellUserRefusal(input: TellUserInput, now: string): string | null {
  if (
    input.zenContext !== undefined &&
    input.kind !== "result" &&
    input.kind !== "failure" &&
    input.kind !== "decide"
  ) {
    return "zenContext applies to a decision, result or failure.";
  }
  if (codePoints(input.text) > INFO_ITEM_TEXT_LIMIT) {
    return `text is ${codePoints(input.text)} characters; keep it to ${INFO_ITEM_TEXT_LIMIT}, the part the user needs, and link the rest with \`url\`.`;
  }
  if (input.key !== undefined && !keyPattern.test(input.key)) {
    return "key is letters, digits and : . _ / @ -, up to 80, like `deploy:staging`.";
  }
  if (input.itemId !== undefined && input.ended !== true) {
    return "itemId withdraws a card: pass ended:true with it.";
  }
  if (input.ended === true) {
    // A withdrawal shows nothing new, so the fields that shape a card are not checked.
    if (input.key === undefined && input.itemId === undefined && input.kind !== "status") {
      return "ended needs the key or itemId of the card it withdraws.";
    }
    if (input.key !== undefined && input.itemId !== undefined) {
      return "ended takes the key or the itemId, not both.";
    }
    return null;
  }
  if (input.kind === "decide") {
    const options = input.options ?? [];
    if (options.length < 2) return 'decide needs options: ["first = recommended", …], 2 to 6.';
    if (options.length > INFO_ITEM_MAX_OPTIONS) {
      return `decide takes at most ${INFO_ITEM_MAX_OPTIONS} options.`;
    }
    const blank = options.find((option) => option.trim() === "");
    if (blank !== undefined) return "an option is blank.";
    const long = options.find((option) => codePoints(option) > INFO_ITEM_OPTION_LIMIT);
    if (long !== undefined) return `option "${long}" is over ${INFO_ITEM_OPTION_LIMIT} characters.`;
    if (new Set(options.map((option) => option.trim())).size !== options.length) {
      return "two options are the same.";
    }
  } else if (input.options !== undefined) {
    return "only decide takes options.";
  }
  if (input.step !== undefined && input.kind !== "act") return "only act takes step.";
  if (input.kind === "act" && input.url === undefined) {
    return "act needs url: the page where the user does it.";
  }
  if (input.url !== undefined) {
    if (!URL.canParse(input.url)) return "url is not an absolute URL.";
    // A client opens it on a tap, so only web pages: no tel:, intent: or app deep links.
    if (!isWebUrl(input.url)) return "url must start with http:// or https://.";
  }
  if (input.etaKind !== undefined && input.eta === undefined) return "etaKind needs eta.";
  if (input.eta !== undefined) {
    const at = openItemWaitUntilInstant(input.eta);
    if (at === null) return "eta is not an ISO time like 2026-12-09T19:00:00Z.";
    if (at <= now) return "eta is in the past.";
  }
  return null;
}

export const TellUserResult = Schema.Struct({
  itemId: InfoItemId,
  state: InfoItemState,
  /** The open item it landed on. */
  answers: Schema.optional(OpenItemId),
  /** The item with the same key it replaced, and how far that one got. */
  replaced: Schema.optional(Schema.Struct({ itemId: InfoItemId, state: InfoItemState })),
  /** The card an `ended` call withdrew, and how far it had got. */
  withdrawn: Schema.optional(Schema.Struct({ itemId: InfoItemId, state: InfoItemState })),
  /** Set when T3 filled the eta from its own data. */
  eta: Schema.optional(IsoDateTime),
  etaKind: Schema.optional(InfoItemEtaKind),
});
export type TellUserResult = typeof TellUserResult.Type;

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
export const InfoItemsSubscribeInput = Schema.Struct({});
export type InfoItemsSubscribeInput = typeof InfoItemsSubscribeInput.Type;

export const InfoItemsMarkInput = Schema.Struct({
  itemIds: Schema.Array(InfoItemId).check(Schema.isMaxLength(200)),
});
export type InfoItemsMarkInput = typeof InfoItemsMarkInput.Type;

/** A decision is answered by one of its `option`s or by the user's own `reply`, never both. */
export const InfoItemsAnswerInput = Schema.Struct({
  retryDelivery: Schema.optional(Schema.Literal(true)),
  uploads: Schema.optional(
    Schema.Struct({
      threadId: ThreadId,
      attachments: Schema.Array(ChatAttachment).check(
        Schema.isMaxLength(PROVIDER_SEND_TURN_MAX_ATTACHMENTS),
      ),
    }),
  ),
  itemId: InfoItemId,
  option: Schema.optional(Schema.String),
  note: Schema.optional(NonBlankString.check(Schema.isMaxLength(4_000))),
  reply: Schema.optional(NonBlankString.check(Schema.isMaxLength(4_000))),
});
export type InfoItemsAnswerInput = typeof InfoItemsAnswerInput.Type;

export const InfoItemsItemInput = Schema.Struct({ itemId: InfoItemId });
export type InfoItemsItemInput = typeof InfoItemsItemInput.Type;

export const InfoItemsListInput = Schema.Struct({
  state: Schema.optional(Schema.Literals(["open", "all"])),
});
export type InfoItemsListInput = typeof InfoItemsListInput.Type;

export const InfoItemsHistoryResult = Schema.Struct({ items: Schema.Array(InfoItem) });
export type InfoItemsHistoryResult = typeof InfoItemsHistoryResult.Type;

export const InfoItemsAck = Schema.Struct({ updated: Schema.Number });
export type InfoItemsAck = typeof InfoItemsAck.Type;

/** How often one model ends a result turn without `tell_user`, over its last result turns. */
export const InfoMissRate = Schema.Struct({
  model: Schema.String,
  resultTurns: Schema.Number,
  misses: Schema.Number,
  falsePositives: Schema.Number,
  feltMissesToday: Schema.Number,
  /** Result checks this model's turns cost in the last 24 hours, and how many it may. */
  checksToday: Schema.Number,
  checksPerDay: Schema.Number,
  /** Those checks at the check model's list price, in USD: an estimate, not a bill. */
  checkCostTodayUsd: Schema.Number,
  /** The models that ran those checks, most first: a check moves off a check model at its limit. */
  checkModels: Schema.Array(Schema.Struct({ model: Schema.String, checks: Schema.Number })),
  /** Whether inferred items of this model show to the user. */
  showing: Schema.Boolean,
  showingSince: Schema.optional(IsoDateTime),
});
export type InfoMissRate = typeof InfoMissRate.Type;

export const InfoMissRatesResult = Schema.Struct({ models: Schema.Array(InfoMissRate) });
export type InfoMissRatesResult = typeof InfoMissRatesResult.Type;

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
  /**
   * On kind "answer": the message that answers and the question it answers; `question` is null on
   * a finding that answers none of his questions.
   */
  answer: Schema.optional(
    Schema.Struct({ message: AgendaQuote, question: Schema.NullOr(AgendaQuote) }),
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
