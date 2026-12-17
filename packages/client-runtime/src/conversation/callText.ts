export interface FocusSource {
  readonly type: string;
  readonly toolName?: string | null | undefined;
  readonly input?: unknown;
}

/** The item the assistant last showed with `agenda_focus`, read from its conversation's tool calls. */
export function latestFocus(items: readonly FocusSource[]) {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]!;
    if (item.type !== "dynamic_tool" || !item.toolName?.endsWith("agenda_focus")) continue;
    const input = item.input as { itemId?: unknown; position?: unknown; total?: unknown } | null;
    if (typeof input?.itemId !== "string") continue;
    return {
      itemId: input.itemId,
      index: typeof input.position === "number" ? input.position : 0,
      total: typeof input.total === "number" ? input.total : 0,
    };
  }
  return null;
}

/** What a voice says from a reply: the words, without markdown marks, links or thread references. */
export function spokenForm(markdown: string): string {
  return markdown
    .replace(/<t3-thread:\/\/[^>]*>/g, "")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/[*_`#>]+/g, "")
    .replace(/^\s*[-+]\s+/gm, "")
    .replace(/\s*\n+\s*/g, ". ")
    .replace(/\s+([.,;:])/g, "$1")
    .replace(/\.{2,}/g, ".")
    .replace(/\s{2,}/g, " ")
    .trim();
}

export interface ReplyRun {
  readonly id: string;
  readonly userMessageId: string | null;
  readonly status: string;
}

export interface ReplyItem {
  readonly type: string;
  readonly runId?: string | null | undefined;
  readonly streaming?: boolean | undefined;
  readonly text?: string | undefined;
}

export type ReplyOf =
  | { readonly status: "pending" }
  | { readonly status: "failed" }
  | { readonly status: "ready"; readonly text: string };

const ENDED_WITHOUT_REPLY = new Set(["failed", "cancelled", "interrupted", "rolled_back"]);

/** The assistant's reply to the user message `messageId`: pending until its run completes. */
export function replyOf(
  messageId: string,
  runs: readonly ReplyRun[],
  items: readonly ReplyItem[],
): ReplyOf {
  const run = runs.findLast((candidate) => candidate.userMessageId === messageId);
  if (run === undefined) return { status: "pending" };
  if (ENDED_WITHOUT_REPLY.has(run.status)) return { status: "failed" };
  if (run.status !== "completed") return { status: "pending" };
  const message = items.findLast(
    (item) => item.type === "assistant_message" && item.streaming !== true && item.runId === run.id,
  );
  return message === undefined
    ? { status: "pending" }
    : { status: "ready", text: message.text ?? "" };
}
