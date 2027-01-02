import { CommandId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { canonicalJsonDigest } from "@t3tools/contracts/canonicalDigest";
import type {
  OrchestrationV2Command,
  ThreadAttentionVote,
} from "@t3tools/contracts/orchestrationV2";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";

/**
 * End-of-reply attention marker, last non-empty line: `::t3-attention{...}`.
 * Carries the same declaration as `t3_thread_attention`. The run takes it off the
 * reply before anything stores or publishes it, and records it while still active.
 */
const ATTENTION_SUMMARY_MAX_CHARS = 400;

export interface AttentionDeclaration {
  readonly vote: typeof ThreadAttentionVote.Type;
  readonly summary?: string;
  readonly parkOnJobId?: string;
}

export interface ParsedAttentionMarker {
  /** The declaration fields, present only when the marker JSON and vote are valid. */
  readonly declaration: AttentionDeclaration | null;
  /** The reply text with the marker line removed. */
  readonly text: string;
}

const MARKER_LINE = /^::t3-attention\s*\{.*\}\s*$/u;

/** The marker line and its JSON body when `line` has the marker shape, else null. */
function markerBody(line: string): string | null {
  const trimmed = line.trim();
  if (!MARKER_LINE.test(trimmed)) return null;
  return trimmed.slice(trimmed.indexOf("{"));
}

function parseDeclaration(body: string): ParsedAttentionMarker["declaration"] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const vote = record.vote;
  if (vote !== "input" && vote !== "result" && vote !== "nothing") return null;
  const summary = typeof record.summary === "string" ? record.summary : undefined;
  if (record.summary !== undefined && summary === undefined) return null;
  const parkOnJobId =
    typeof record.parkOnJobId === "string" && record.parkOnJobId.trim() !== ""
      ? record.parkOnJobId.trim()
      : undefined;
  if (record.parkOnJobId !== undefined && parkOnJobId === undefined) return null;
  if (parkOnJobId !== undefined && (/\s/u.test(parkOnJobId) || parkOnJobId.length > 128)) {
    return null;
  }
  return {
    vote,
    ...(summary === undefined ? {} : { summary }),
    ...(parkOnJobId === undefined ? {} : { parkOnJobId }),
  };
}

/**
 * Parses a trailing attention marker. Returns null when the last non-empty line is
 * not a marker. A marker-shaped line whose JSON or vote is invalid still strips,
 * with `declaration: null`, so the raw marker never reaches the reader.
 */
export function parseAttentionMarker(text: string): ParsedAttentionMarker | null {
  const lines = text.split("\n");
  let last = lines.length - 1;
  while (last > 0 && lines[last]!.trim() === "") last--;
  const body = markerBody(lines[last]!);
  if (body === null) return null;
  const kept = lines.slice(0, last).join("\n").trimEnd();
  return { declaration: parseDeclaration(body), text: kept };
}

/** The reply text with a trailing attention marker removed; unchanged without one. */
export function stripAttentionMarker(text: string): string {
  return parseAttentionMarker(text)?.text ?? text;
}

export function validateAttentionDeclaration(input: {
  readonly vote: typeof ThreadAttentionVote.Type;
  readonly summary?: string | undefined;
  readonly hasPendingUserInputCard: boolean;
}):
  | { readonly ok: true; readonly summary?: string }
  | { readonly ok: false; readonly message: string } {
  if (input.vote === "nothing") return { ok: true };
  const normalized = input.summary?.replace(/\s+/gu, " ").trim() ?? "";
  if (normalized.length > ATTENTION_SUMMARY_MAX_CHARS) {
    return {
      ok: false,
      message: `\`summary\` must be ${ATTENTION_SUMMARY_MAX_CHARS} characters or fewer (1-2 plain standalone sentences).`,
    };
  }
  if (input.vote === "input") {
    if (!normalized && !input.hasPendingUserInputCard) {
      return {
        ok: false,
        message:
          "vote 'input' requires a plain standalone `summary` stating the exact question or action needed from the user (prefer `ask_decision` for decisions). If waiting on another session or reporting status, vote 'nothing'.",
      };
    }
    return normalized ? { ok: true, summary: normalized } : { ok: true };
  }
  if (!normalized) {
    return {
      ok: false,
      message:
        "vote 'result' requires a plain standalone `summary` stating what new answer, change, or deliverable is ready for the user to inspect. If this turn only answered an agent, relayed status, or waits on another session, vote 'nothing'.",
    };
  }
  return { ok: true, summary: normalized };
}

const MARKER_NAME = "::t3-attention";

/** A streaming reply without a last line that is, or may still become, the marker. */
function holdAttentionMarker(text: string): string {
  const end = text.trimEnd().length;
  const start = text.lastIndexOf("\n", end - 1) + 1;
  const line = text.slice(start, end).trim();
  if (!line.startsWith(":")) return text;
  return MARKER_NAME.startsWith(line) || line.startsWith(MARKER_NAME)
    ? text.slice(0, start).trimEnd()
    : text;
}

/** The event with the marker taken off the assistant reply it carries. */
export function stripAttentionMarkerEvent(event: ProviderAdapter.ProviderAdapterEvent): {
  readonly event: ProviderAdapter.ProviderAdapterEvent;
  readonly marker?: AttentionDeclaration;
} {
  const reply =
    event.type === "message.updated" && event.message.role === "assistant"
      ? event.message
      : event.type === "turn_item.updated" && event.turnItem.type === "assistant_message"
        ? event.turnItem
        : undefined;
  if (reply === undefined) return { event };
  const parsed = reply.streaming ? null : parseAttentionMarker(reply.text);
  const text = reply.streaming ? holdAttentionMarker(reply.text) : (parsed?.text ?? reply.text);
  if (text === reply.text) return { event };
  const stripped =
    event.type === "message.updated"
      ? { ...event, message: { ...event.message, text } }
      : event.type === "turn_item.updated" && event.turnItem.type === "assistant_message"
        ? { ...event, turnItem: { ...event.turnItem, text } }
        : event;
  return { event: stripped, ...(parsed?.declaration ? { marker: parsed.declaration } : {}) };
}

/** Records a marker the way `t3_thread_attention` records a call, under the same rules. */
export const declareAttentionMarker = Effect.fn("attentionMarker.declare")(function* <E, R>(
  dispatch: (command: OrchestrationV2Command) => Effect.Effect<unknown, E, R>,
  input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly marker: AttentionDeclaration;
  },
) {
  const { vote, summary, parkOnJobId } = input.marker;
  const validated = validateAttentionDeclaration({
    vote,
    summary,
    hasPendingUserInputCard: false,
  });
  if (!validated.ok) {
    yield* Effect.logWarning("attention marker carries no usable declaration", {
      threadId: input.threadId,
      runId: input.runId,
      reason: validated.message,
    });
    return;
  }
  const attentionDeclaration = {
    runId: input.runId,
    vote,
    ...(validated.summary === undefined ? {} : { summary: validated.summary }),
    ...(parkOnJobId === undefined ? {} : { parkOnJobId }),
  };
  yield* dispatch({
    type: "thread.metadata.update",
    threadId: input.threadId,
    commandId: CommandId.make(
      `server:attention-marker:${canonicalJsonDigest(attentionDeclaration)}`,
    ),
    attentionDeclaration,
  });
});
