import type { OrchestrationV2TurnItem } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { toolCallsOf } from "../orchestration-v2/TurnEndCheckReactor.ts";

/**
 * The fixed head of the shadow check's prompt. It comes first and never changes, so a provider's
 * prompt cache serves it for every turn; only the message after it differs.
 */
export const SHADOW_CHECK_INSTRUCTIONS = `You check one finished turn of a coding agent.

The agent has a tool, tell_user, for what the user needs from a turn: a result (the work is finished, with what changed or was found) or a failure (it could not be done). This turn ended without calling it. Decide from the agent's last message whether it should have.

Not a result: progress, plans, what the agent will do next, acknowledgements, questions back to the user, waiting on something, or a message that only restates the request.

Answer "none" when the last message carries no result or failure. Otherwise answer "result: " or "failure: " followed by what the user needs to know, in at most two sentences, using the message's own words, under 300 characters.`;

const OUTPUT_FORMAT =
  'Return only a JSON object with a single "transcription" string holding your answer. Do not include Markdown fences or commentary.';

const MESSAGE_LIMIT = 6_000;

export function shadowCheckPrompt(lastMessage: string): string {
  const message = Array.from(lastMessage).slice(-MESSAGE_LIMIT).join("");
  return `${SHADOW_CHECK_INSTRUCTIONS}\n\n<last_message>\n${message}\n</last_message>\n\n${OUTPUT_FORMAT}`;
}

export type ShadowVerdict =
  | { readonly label: "no_miss" }
  | {
      readonly label: "miss";
      readonly inferred: { readonly kind: "result" | "failure"; readonly text: string };
    };

/** Some models put the whole requested JSON object inside its own `transcription` field. */
function unwrapTranscription(answer: string): string {
  if (!answer.startsWith("{")) return answer;
  try {
    const parsed: unknown = JSON.parse(answer);
    return typeof parsed === "object" &&
      parsed !== null &&
      "transcription" in parsed &&
      typeof parsed.transcription === "string"
      ? parsed.transcription.trim()
      : answer;
  } catch {
    return answer;
  }
}

/** The check's answer, or null when it is neither form; an unreadable answer labels nothing. */
export function parseShadowVerdict(answer: string): ShadowVerdict | null {
  const trimmed = unwrapTranscription(answer.trim()).replace(/^["'`]+|["'`]+$/g, "");
  if (/^none\.?$/i.test(trimmed)) return { label: "no_miss" };
  const match = /^(result|failure)\s*:\s*([\s\S]+)$/i.exec(trimmed);
  if (match === null) return null;
  const text = match[2]!.trim();
  if (text === "") return null;
  return {
    label: "miss",
    inferred: { kind: match[1]!.toLowerCase() as "result" | "failure", text },
  };
}

/** Whether the turn told the user anything, through the MCP tool or T3's CLI. */
export function turnTold(items: ReadonlyArray<OrchestrationV2TurnItem>): boolean {
  return toolCallsOf(items).some((call) =>
    call.type === "mcp_tool_call"
      ? call.tool === "tell_user"
      : call.type === "command_execution" && /\bt3\b[^\n]*\binfo-items\s+tell\b/.test(call.command),
  );
}

/**
 * A turn too small to hold a result: no tool call and a one-line answer. The check skips it, so
 * a chat reply never costs a model call.
 */
export function isTrivialTurn(
  items: ReadonlyArray<OrchestrationV2TurnItem>,
  reply: string,
): boolean {
  return toolCallsOf(items).length === 0 && !reply.trim().includes("\n");
}

/**
 * A reply that only asks for the state of things ("eta?", "status", "done?"): the user had to ask
 * for something that should have been on screen.
 */
export function isStatusPull(text: string): boolean {
  const trimmed = text.trim().toLowerCase();
  if (trimmed.length > 24) return false;
  return /^(and\s+)?(eta|status|state|update|news|progress|done|finished|ready|now|so|well)\s*[?!.]*$/.test(
    trimmed,
  );
}

/** The text generation provider's state as the shadow check sees it. */
export interface CheckState {
  readonly failures: number;
  readonly retryAt: string | null;
}

export const initialCheckState: CheckState = { failures: 0, retryAt: null };

const FIRST_BACKOFF_MINUTES = 5;
const MAX_BACKOFF_MINUTES = 6 * 60;

/** A provider that failed is left alone until its backoff ends. */
export function checkMayRun(state: CheckState, now: string): boolean {
  return state.retryAt === null || now >= state.retryAt;
}

/**
 * The state after a check, and what to report: `failing` on the first failure after success,
 * `recovered` on the first success after failing, nothing otherwise. A failure doubles the wait,
 * from 5 minutes up to 6 hours.
 */
export function afterCheck(
  state: CheckState,
  outcome: { readonly ok: boolean; readonly at: string },
): { readonly state: CheckState; readonly report: "failing" | "recovered" | null } {
  if (outcome.ok) {
    return { state: initialCheckState, report: state.failures > 0 ? "recovered" : null };
  }
  const failures = state.failures + 1;
  const minutes = Math.min(MAX_BACKOFF_MINUTES, FIRST_BACKOFF_MINUTES * 2 ** (failures - 1));
  const retryAt = DateTime.formatIso(DateTime.add(DateTime.makeUnsafe(outcome.at), { minutes }));
  return { state: { failures, retryAt }, report: failures === 1 ? "failing" : null };
}

/** Replay and dev providers replay recorded turns; checking them measures nothing. */
export function isCheckedDriver(providerInstanceId: string): boolean {
  return !/^dev/i.test(providerInstanceId);
}
