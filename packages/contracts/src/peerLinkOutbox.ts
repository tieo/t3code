import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { OrchestrationV2LinkedSender } from "./orchestrationV2.ts";
import { RuntimeMode } from "./providerPolicy.ts";

/**
 * What a linked environment may ask of the environment that linked it, carried over the link the
 * linking side already holds: the linking side pulls these from the linked side's outbox, so the
 * linked side never holds a credential for it. Only these operations exist; the linking side
 * refuses any other.
 */
const LINKER_OUTBOX_OPERATIONS = ["send", "search"] as const;
export type LinkerOutboxOperation = (typeof LINKER_OUTBOX_OPERATIONS)[number];

/** Largest message text the outbox takes and the linking side accepts. */
export const LINKER_OUTBOX_MESSAGE_MAX_CHARACTERS = 16_000;
/** How long a queued message waits for the linking side before it expires. */
export const LINKER_OUTBOX_MESSAGE_TTL_MS = 24 * 60 * 60 * 1000;
/** The longest pull the linked side holds open. */
export const LINKER_OUTBOX_MAX_WAIT_MS = 30_000;
/** Most messages the linking side handles from one pull reply, whatever the reply holds. */
export const LINKER_OUTBOX_MAX_MESSAGES_PER_PULL = 10;
/** Messages one link delivers to threads in a day. */
export const PEER_LINK_INBOUND_DAILY_LIMIT = 200;
/** Queued messages one link session may hold at the linked side. */
export const LINKER_OUTBOX_MAX_QUEUED_PER_SESSION = 500;

export const LinkerSendPayload = Schema.Struct({
  threadId: ThreadId,
  message: Schema.String,
  mode: Schema.optional(Schema.Literals(["auto", "queue", "steer", "restart"])),
});
export type LinkerSendPayload = typeof LinkerSendPayload.Type;

export const LinkerSearchPayload = Schema.Struct({
  query: Schema.String,
  limit: Schema.optional(Schema.Int),
});
export type LinkerSearchPayload = typeof LinkerSearchPayload.Type;

export const LinkerOutboxMessage = Schema.Struct({
  id: TrimmedNonEmptyString,
  /** Not narrowed to the known operations, so an unknown one is refused with a reason, not a decode error. */
  operation: Schema.String,
  payload: Schema.Record(Schema.String, Schema.Json),
  /** The thread on the linked side the message is made for. The linking side names the environment itself. */
  sender: Schema.optional(
    Schema.Struct({ threadId: OrchestrationV2LinkedSender.fields.threadId, title: Schema.String }),
  ),
});
export type LinkerOutboxMessage = typeof LinkerOutboxMessage.Type;

export const LinkerOutboxPullRequest = Schema.Struct({
  /** False while the linking side takes no messages from here; the linked side then refuses what is queued. */
  accepting: Schema.Boolean,
  waitMs: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: LINKER_OUTBOX_MAX_WAIT_MS })),
  max: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 20 })),
});
export type LinkerOutboxPullRequest = typeof LinkerOutboxPullRequest.Type;

export const LinkerOutboxPullResult = Schema.Struct({
  messages: Schema.Array(LinkerOutboxMessage),
  /** Messages still waiting for this link after these, for the linking side to show. */
  queued: Schema.optional(NonNegativeInt),
});
export type LinkerOutboxPullResult = typeof LinkerOutboxPullResult.Type;

export const LinkerOutboxOutcome = Schema.Union([
  Schema.Struct({
    state: Schema.Literal("delivered"),
    result: Schema.Record(Schema.String, Schema.Json),
  }),
  Schema.Struct({ state: Schema.Literal("rejected"), reason: Schema.String }),
]);
export type LinkerOutboxOutcome = typeof LinkerOutboxOutcome.Type;

export const LinkerOutboxAck = Schema.Struct({
  id: TrimmedNonEmptyString,
  outcome: LinkerOutboxOutcome,
});
export type LinkerOutboxAck = typeof LinkerOutboxAck.Type;

export const LinkerOutboxAckResult = Schema.Struct({ recorded: Schema.Boolean });
export type LinkerOutboxAckResult = typeof LinkerOutboxAckResult.Type;

/** What the linking side lets the linked environment do over a link, set per link. */
export const PeerLinkInbound = Schema.Struct({
  environmentId: EnvironmentId,
  /** Off until the user turns it on. */
  enabled: Schema.Boolean,
  /** The only threads it may send to. Empty: none, so the switch cannot be on. */
  threadIds: Schema.Array(ThreadId),
  /** The listed threads whose user confirmed that messages from the other machine reach a thread that runs without asking. */
  fullAccessThreadIds: Schema.Array(ThreadId),
});
export type PeerLinkInbound = typeof PeerLinkInbound.Type;

/** Why a link's switch cannot be turned on, in words the person turning it on can act on. */
export const PEER_LINK_INBOUND_NEEDS_THREADS =
  "Turning this on needs at least one thread the linked environment may send to. A message from another machine reaches a thread as an agent's message, so you choose which threads take it.";

export class PeerLinkInboundError extends Schema.TaggedError<PeerLinkInboundError>()(
  "PeerLinkInboundError",
  { message: Schema.String },
) {}

/** A link's switch as Settings shows it: what the server knows, and `null` where it cannot read it. */
export const PeerLinkInboundState = Schema.Struct({
  environmentId: EnvironmentId,
  enabled: Schema.Boolean,
  threads: Schema.Array(
    Schema.Struct({
      threadId: ThreadId,
      title: Schema.NullOr(Schema.String),
      /** The thread's mode now; `null` where it cannot be read. */
      runtimeMode: Schema.NullOr(RuntimeMode),
      /** Whether messages are refused until the user confirms: the thread runs without asking and has no confirmation. */
      needsFullAccessConfirmation: Schema.Boolean,
    }),
  ),
  /** Messages the linked environment delivered here in the last day. */
  deliveredLastDay: NonNegativeInt,
  /** Messages the link may deliver per day. */
  dailyLimit: NonNegativeInt,
  lastDeliveryAt: Schema.NullOr(IsoDateTime),
  /** Messages waiting at the linked environment as of its last answer; `null` before one. */
  queued: Schema.NullOr(NonNegativeInt),
  /** When the linked environment last answered a pull. */
  lastPulledAt: Schema.NullOr(IsoDateTime),
});
export type PeerLinkInboundState = typeof PeerLinkInboundState.Type;

export const PeerLinkInboundSetInput = Schema.Struct({
  environmentId: EnvironmentId,
  enabled: Schema.Boolean,
  threadIds: Schema.Array(ThreadId),
  /** The threads whose full-access mode the user confirmed; left out, the stored confirmations stay for threads still listed. */
  fullAccessThreadIds: Schema.optional(Schema.Array(ThreadId)),
});
export type PeerLinkInboundSetInput = typeof PeerLinkInboundSetInput.Type;

/** What `t3_thread_send` answers while the linking side has not yet picked the message up. */
export const OrchestratorMcpThreadSendQueued = Schema.Struct({
  state: Schema.Literal("queued"),
  environmentId: EnvironmentId,
  messageId: TrimmedNonEmptyString,
  queued: NonNegativeInt,
  message: Schema.String,
});
export type OrchestratorMcpThreadSendQueued = typeof OrchestratorMcpThreadSendQueued.Type;
