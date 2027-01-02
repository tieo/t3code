import type { ThreadAttentionVote } from "@t3tools/contracts/orchestrationV2";

/**
 * End-of-reply attention marker, last non-empty line: `::t3-attention{...}`.
 * Carries the same declaration as `t3_thread_attention`; the reactor records it
 * and the marker line is stripped from the visible reply.
 */
const ATTENTION_SUMMARY_MAX_CHARS = 400;

export interface ParsedAttentionMarker {
  /** The declaration fields, present only when the marker JSON and vote are valid. */
  readonly declaration: {
    readonly vote: typeof ThreadAttentionVote.Type;
    readonly summary?: string;
    readonly parkOnJobId?: string;
  } | null;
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
