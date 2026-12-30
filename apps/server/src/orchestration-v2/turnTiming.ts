import type {
  OrchestrationV2ProviderTurn,
  OrchestrationV2ProviderTurnTiming,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderTurnId } from "@t3tools/contracts/baseSchemas";

export interface TurnOutputSpan {
  readonly first: string;
  readonly last: string;
}

const MAX_TRACKED_TURNS = 1024;

const TERMINAL_STATUSES: ReadonlySet<OrchestrationV2ProviderTurn["status"]> = new Set([
  "completed",
  "interrupted",
  "failed",
  "cancelled",
]);

/** First and last model output per turn, read off the item events as the server ingests them. */
export function makeTurnOutputTracker() {
  const spans = new Map<ProviderTurnId, TurnOutputSpan>();
  return {
    /** Text the model produced for the turn counts as output; tool rows and user messages do not. */
    observe(item: OrchestrationV2TurnItem, at: string): void {
      if (item.providerTurnId === null) return;
      if (item.type !== "assistant_message" && item.type !== "reasoning") return;
      if (item.type === "assistant_message" && item.delivery === "async") return;
      if (item.text.length === 0) return;
      const span = spans.get(item.providerTurnId);
      if (span === undefined) {
        spans.set(item.providerTurnId, { first: at, last: at });
        if (spans.size > MAX_TRACKED_TURNS) {
          const oldest = spans.keys().next().value;
          if (oldest !== undefined) spans.delete(oldest);
        }
      } else {
        spans.set(item.providerTurnId, { first: span.first, last: at });
      }
    },
    get: (turnId: ProviderTurnId) => spans.get(turnId),
  };
}

/** Only a complete main-agent count is a turn total; anything less would read as a slow model. */
export function reportedOutputTokens(turn: OrchestrationV2ProviderTurn): number | undefined {
  const usage = turn.turnTokenUsage;
  if (usage === undefined || usage.usageStatus !== "complete" || usage.localCommand === true) {
    return undefined;
  }
  return usage.outputTokens;
}

/**
 * The timing record of a turn that has ended, or undefined where none can be told: the turn never
 * started, never produced output, or its model is not known.
 */
export function timingOfEndedTurn(input: {
  readonly turn: OrchestrationV2ProviderTurn;
  readonly span: TurnOutputSpan | undefined;
  readonly model: string | undefined;
}): OrchestrationV2ProviderTurnTiming | undefined {
  const { turn, span, model } = input;
  if (!TERMINAL_STATUSES.has(turn.status) || turn.timing !== undefined) return undefined;
  if (turn.startedAt === null || span === undefined || model === undefined) return undefined;
  const outputTokens = reportedOutputTokens(turn);
  return {
    model,
    firstOutputAt: span.first,
    lastOutputAt: span.last,
    ...(outputTokens === undefined ? {} : { outputTokens }),
  };
}
