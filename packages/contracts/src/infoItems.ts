import * as Schema from "effect/Schema";

import { IsoDateTime, NonBlankString, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { OpenItemId, openItemWaitUntilInstant } from "./orchestratorMcp.ts";
import { ThreadDigest } from "./zenDigest.ts";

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

export const TellUserInput = Schema.Struct({
  kind: TellUserKind.annotate({
    description:
      "result: work finished. failure: it did not work. decide: the user must choose (needs `options`). act: the user must do something (needs `url`). status: what this session is doing now, with `eta`.",
  }),
  text: NonBlankString.check(Schema.isMaxLength(4_000)).annotate({
    description: `What the user needs to know, standing alone, at most ${INFO_ITEM_TEXT_LIMIT} characters.`,
  }),
  about: Schema.optional(
    OpenItemId.annotate({ description: "The open item (`open-item:…`) this answers." }),
  ),
  key: Schema.optional(
    Schema.String.annotate({
      description:
        "Results that supersede each other (`check:nightly`): a newer item with the same key replaces the older.",
    }),
  ),
  ended: Schema.optional(
    Schema.Boolean.annotate({
      description: "With status or `key`: the state is over; it leaves.",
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
  if (codePoints(input.text) > INFO_ITEM_TEXT_LIMIT) {
    return `text is ${codePoints(input.text)} characters; keep it to ${INFO_ITEM_TEXT_LIMIT}, the part the user needs, and link the rest with \`url\`.`;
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
  if (input.key !== undefined && !keyPattern.test(input.key)) {
    return "key is letters, digits and : . _ / @ -, up to 80, like `deploy:staging`.";
  }
  if (input.ended === true && input.key === undefined && input.kind !== "status") {
    return "ended needs the key it ends.";
  }
  if (input.etaKind !== undefined && input.eta === undefined) return "etaKind needs eta.";
  if (input.eta !== undefined) {
    const at = openItemWaitUntilInstant(input.eta);
    if (at === null) return "eta is not an ISO time like 2026-12-09T19:00:00Z.";
    if (input.ended !== true && at <= now) return "eta is in the past.";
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

export const InfoItem = Schema.Struct({
  itemId: InfoItemId,
  kind: InfoItemKind,
  text: Schema.String,
  source: InfoItemSource,
  threadId: Schema.NullOr(ThreadId),
  about: Schema.optional(OpenItemId),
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
  /** The latest digest of each thread whose run completed; absent when there is none. */
  digests: Schema.optional(Schema.Array(ThreadDigest)),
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
    digests: Schema.optional(Schema.Array(ThreadDigest)),
  }),
  Schema.Struct({
    kind: Schema.Literal("delta"),
    upserted: Schema.Array(InfoItem),
    removed: Schema.Array(InfoItemId),
    /** The whole turn-end list when it changed; absent when it did not. */
    turnEnds: Schema.optional(Schema.Array(InfoTurnEnd)),
    /** The digests that changed; each replaces the held digest of its thread. */
    digests: Schema.optional(Schema.Array(ThreadDigest)),
    /** Threads whose digest is gone (archived, deleted, pruned); the client drops theirs. */
    removedDigests: Schema.optional(Schema.Array(ThreadId)),
  }),
]);
export type InfoItemsLiveEvent = typeof InfoItemsLiveEvent.Type;

/** Folds a live event into the list a client holds. */
export function applyInfoItemsEvent(
  current: InfoItemsListResult | undefined,
  event: InfoItemsLiveEvent,
): InfoItemsListResult {
  if (event.kind === "snapshot") {
    return {
      items: event.items,
      turnEnds: event.turnEnds,
      ...(event.digests === undefined ? {} : { digests: event.digests }),
    };
  }
  const base = current ?? { items: [], turnEnds: [] };
  const replaced = new Set([...event.removed, ...event.upserted.map((item) => item.itemId)]);
  const gone = new Set(event.removedDigests ?? []);
  const held = (base.digests ?? []).filter((digest) => !gone.has(digest.threadId));
  const digests =
    event.digests === undefined && event.removedDigests === undefined
      ? base.digests
      : [
          ...(event.digests ?? []),
          ...held.filter(
            (digest) => !(event.digests ?? []).some((next) => next.threadId === digest.threadId),
          ),
        ];
  return {
    items: [...event.upserted, ...base.items.filter((item) => !replaced.has(item.itemId))],
    turnEnds: event.turnEnds ?? base.turnEnds,
    ...(digests === undefined ? {} : { digests }),
  };
}
export const InfoItemsSubscribeInput = Schema.Struct({
  /** Thread digests are large; only the Zen client asks for them. */
  digests: Schema.optional(Schema.Boolean),
});
export type InfoItemsSubscribeInput = typeof InfoItemsSubscribeInput.Type;

export const InfoItemsMarkInput = Schema.Struct({
  itemIds: Schema.Array(InfoItemId).check(Schema.isMaxLength(200)),
});
export type InfoItemsMarkInput = typeof InfoItemsMarkInput.Type;

export const InfoItemsAnswerInput = Schema.Struct({
  itemId: InfoItemId,
  option: Schema.String,
});
export type InfoItemsAnswerInput = typeof InfoItemsAnswerInput.Type;

export const InfoItemsItemInput = Schema.Struct({ itemId: InfoItemId });
export type InfoItemsItemInput = typeof InfoItemsItemInput.Type;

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
