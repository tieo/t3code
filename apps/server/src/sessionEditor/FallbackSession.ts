// provider-specific: antigravity, muse and opencode are handled by the fallback route, which leaves their native stores untouched
import {
  DEFAULT_HANDOFF_TOKEN_CAP,
  handoffByteCap,
  handoffCoverage,
  historyCost,
} from "@t3tools/provider-core/server/handoffBudget";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2HistoricalMessage } from "@t3tools/contracts/orchestrationV2";

/** Providers whose own history file the editor rewrites. Every other provider goes through the fallback. */
// Antigravity stores serialized trajectory steps. Muse retained frames and rewind catalogs
// validate content hashes and byte offsets. OpenCode v2 replays events into its message tables.
// The fallback keeps these stores intact when the editor cannot update their native invariants.
const IN_PLACE_DRIVERS: ReadonlySet<string> = new Set(["claudeAgent", "codex", "pi"]);

export type ChangeRoute = "in_place" | "fallback";

/** Shown beside Apply, before the user applies. */
export const changeRoute = (
  driver: ProviderDriverKind | string,
  inPlaceDrivers: ReadonlySet<string> = IN_PLACE_DRIVERS,
): ChangeRoute => (inPlaceDrivers.has(driver) ? "in_place" : "fallback");

export interface EditedMessage {
  readonly role: "user" | "assistant";
  readonly text: string;
}

const FALLBACK_STEP_TIMEOUT = Duration.seconds(180);

export class FallbackPortError extends Schema.TaggedError<FallbackPortError>()(
  "FallbackPortError",
  { message: Schema.String },
) {}

export interface FallbackThreadState {
  readonly turnRunning: boolean;
  readonly activeSessionId: string | null;
}

/** What the orchestrator implements; the service holds only the ordering and the guards. */
export interface FallbackPorts {
  readonly threadState: (threadId: ThreadId) => Effect.Effect<FallbackThreadState>;
  /** Starts a new provider chat on the same T3 thread, seeded with `context` and `messages`. The old session stays active. */
  readonly startSeededSession: (input: {
    readonly threadId: ThreadId;
    readonly context: string;
    readonly messages: ReadonlyArray<OrchestrationV2HistoricalMessage>;
  }) => Effect.Effect<{ readonly sessionId: string }, FallbackPortError>;
  /** Resolves when the new session has answered once. */
  readonly awaitFirstAnswer: (input: {
    readonly threadId: ThreadId;
    readonly sessionId: string;
  }) => Effect.Effect<void, FallbackPortError>;
  /** Makes `to` the thread's active session, ends `from`, and records the quiet mark on the thread. */
  readonly commitSwitch: (input: {
    readonly threadId: ThreadId;
    readonly from: string | null;
    readonly to: string;
  }) => Effect.Effect<void, FallbackPortError>;
  /** Ends a new session that did not become active. */
  readonly discardSession: (input: {
    readonly threadId: ThreadId;
    readonly sessionId: string;
  }) => Effect.Effect<void>;
}

export type FallbackApplyOutcome =
  | { readonly _tag: "Applied"; readonly sessionId: string }
  | { readonly _tag: "AlreadyApplied"; readonly sessionId: string }
  | {
      readonly _tag: "Refused";
      readonly reason: "turn_running" | "empty" | "busy";
    }
  | {
      readonly _tag: "Refused";
      readonly reason: "over_budget";
      readonly bytes: number;
      readonly budget: number;
    }
  | { readonly _tag: "Failed"; readonly message: string };

export interface FallbackSessionServiceShape {
  readonly applyViaFallback: (
    threadId: ThreadId,
    editedConversation: ReadonlyArray<EditedMessage>,
  ) => Effect.Effect<FallbackApplyOutcome>;
  /** The size the seed would take and the budget it is held to, for the apply bar. */
  readonly measure: (
    threadId: ThreadId,
    editedConversation: ReadonlyArray<EditedMessage>,
  ) => { readonly bytes: number; readonly budget: number };
}

class FallbackSessionService extends Context.Service<
  FallbackSessionService,
  FallbackSessionServiceShape
>()("t3/sessionEditor/FallbackSession/FallbackSessionService") {}

const toHistorical = (
  threadId: ThreadId,
  conversation: ReadonlyArray<EditedMessage>,
): OrchestrationV2HistoricalMessage[] =>
  conversation.map(
    (message, index) =>
      ({
        role: message.role,
        text: message.text,
        threadId,
        runId: null,
        itemId: `edited-${index}`,
        providerThreadId: null,
        status: "completed",
        kind: message.role === "user" ? "user_message" : "assistant_message",
      }) as OrchestrationV2HistoricalMessage,
  );

const sameConversation = (a: ReadonlyArray<EditedMessage>, b: ReadonlyArray<EditedMessage>) =>
  a.length === b.length && a.every((m, i) => m.role === b[i]?.role && m.text === b[i]?.text);

const contextFor = (threadId: ThreadId, count: number) =>
  `${handoffCoverage({ threadId, coveredRunOrdinals: { from: 1, to: 1 }, items: [] })}\nEdited conversation, ${count} messages, replaces the earlier session's history.`;

export const make = Effect.fn("FallbackSession.make")(function* (
  ports: FallbackPorts,
  options?: { readonly tokenCap?: number; readonly stepTimeout?: Duration.Duration },
) {
  const tokenCap = options?.tokenCap ?? DEFAULT_HANDOFF_TOKEN_CAP;
  const stepTimeout = options?.stepTimeout ?? FALLBACK_STEP_TIMEOUT;
  const inFlight = yield* Ref.make(new Set<string>());
  const applied = yield* Ref.make(
    new Map<string, { conversation: ReadonlyArray<EditedMessage>; sessionId: string }>(),
  );
  const budget = handoffByteCap(tokenCap);

  const measure: FallbackSessionServiceShape["measure"] = (threadId, conversation) => ({
    bytes: historyCost(
      toHistorical(threadId, conversation),
      contextFor(threadId, conversation.length),
    ),
    budget,
  });

  const fail = (message: string): FallbackApplyOutcome => ({ _tag: "Failed", message });
  const bounded = <A>(effect: Effect.Effect<A, FallbackPortError>, what: string) =>
    effect.pipe(
      Effect.timeoutOrElse({
        duration: stepTimeout,
        orElse: () => Effect.fail(new FallbackPortError({ message: `${what} timed out` })),
      }),
    );

  const run = Effect.fn("FallbackSession.apply")(function* (
    threadId: ThreadId,
    conversation: ReadonlyArray<EditedMessage>,
  ) {
    const before = yield* ports.threadState(threadId);
    if (before.turnRunning) return { _tag: "Refused", reason: "turn_running" } as const;
    const size = measure(threadId, conversation);
    if (size.bytes > size.budget)
      return {
        _tag: "Refused",
        reason: "over_budget",
        bytes: size.bytes,
        budget: size.budget,
      } as const;
    const messages = toHistorical(threadId, conversation);
    const started = yield* Effect.result(
      bounded(
        ports.startSeededSession({
          threadId,
          context: contextFor(threadId, conversation.length),
          messages,
        }),
        "starting the new session",
      ),
    );
    if (started._tag === "Failure") return fail(started.failure.message);
    const sessionId = started.success.sessionId;
    const discard = (outcome: FallbackApplyOutcome) =>
      ports.discardSession({ threadId, sessionId }).pipe(Effect.as(outcome));
    const answered = yield* Effect.result(
      bounded(ports.awaitFirstAnswer({ threadId, sessionId }), "the new session's first answer"),
    );
    if (answered._tag === "Failure") return yield* discard(fail(answered.failure.message));
    // A turn can start in the old session while the new one was loading; switching would drop it.
    const after = yield* ports.threadState(threadId);
    if (after.turnRunning || after.activeSessionId !== before.activeSessionId)
      return yield* discard({ _tag: "Refused", reason: "turn_running" });
    const committed = yield* Effect.result(
      bounded(
        ports.commitSwitch({ threadId, from: before.activeSessionId, to: sessionId }),
        "switching the session",
      ),
    );
    if (committed._tag === "Failure") return yield* discard(fail(committed.failure.message));
    yield* Ref.update(applied, (map) => new Map(map).set(threadId, { conversation, sessionId }));
    return { _tag: "Applied", sessionId } as const;
  });

  const applyViaFallback: FallbackSessionServiceShape["applyViaFallback"] = Effect.fn(
    "FallbackSession.applyViaFallback",
  )(function* (threadId, conversation) {
    if (conversation.length === 0) return { _tag: "Refused", reason: "empty" } as const;
    const previous = (yield* Ref.get(applied)).get(threadId);
    if (previous !== undefined && sameConversation(previous.conversation, conversation))
      return { _tag: "AlreadyApplied", sessionId: previous.sessionId } as const;
    const claimed = yield* Ref.modify(inFlight, (set) =>
      set.has(threadId) ? [false, set] : [true, new Set(set).add(threadId)],
    );
    if (!claimed) return { _tag: "Refused", reason: "busy" } as const;
    return yield* run(threadId, conversation).pipe(
      Effect.ensuring(
        Ref.update(inFlight, (set) => {
          const next = new Set(set);
          next.delete(threadId);
          return next;
        }),
      ),
    );
  });

  return FallbackSessionService.of({ applyViaFallback, measure });
});
