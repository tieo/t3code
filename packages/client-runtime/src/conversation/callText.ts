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
    const input = item.input as {
      itemId?: unknown;
      position?: unknown;
      total?: unknown;
      title?: unknown;
    } | null;
    if (typeof input?.itemId !== "string") continue;
    return {
      itemId: input.itemId,
      index: typeof input.position === "number" ? input.position : 0,
      total: typeof input.total === "number" ? input.total : 0,
      title: typeof input.title === "string" ? input.title : null,
    };
  }
  return null;
}

/** What a voice says from a reply: the words, without markdown marks, links or thread references. */
export function spokenForm(markdown: string, language = "auto"): string {
  // Leave numerals to the selected voice when its language is determined during synthesis.
  const locale = language.toLowerCase().split(/[-_]/)[0];
  const three = locale === "de" ? "drei" : locale === "en" ? "three" : "3";
  return markdown
    .replace(/<t3-thread:\/\/[^>]*>/g, "")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/https?:\/\/\S+/g, "")
    .replace(
      /\b([tl])3[ \t]*code\b/gi,
      (_, letter: string) => `${letter.toUpperCase()} ${three} Code`,
    )
    .replace(/\bPRs\b/g, "Pull Requests")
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
  /** Everything the assistant said for the message so far; `done` once its run completed. */
  | { readonly status: "text"; readonly text: string; readonly done: boolean };

const ENDED_WITHOUT_REPLY = new Set(["failed", "cancelled", "interrupted", "rolled_back"]);

/**
 * The assistant's reply to the user message `messageId`: its assistant messages joined by line
 * breaks, growing while the run streams, so a caller can speak each sentence as it completes.
 */
export function replyOf(
  messageId: string,
  runs: readonly ReplyRun[],
  items: readonly ReplyItem[],
): ReplyOf {
  const run = runs.findLast((candidate) => candidate.userMessageId === messageId);
  if (run === undefined) return { status: "pending" };
  if (ENDED_WITHOUT_REPLY.has(run.status)) return { status: "failed" };
  const messages = items.filter(
    (item) => item.type === "assistant_message" && item.runId === run.id,
  );
  const done = run.status === "completed" && messages.every((item) => item.streaming !== true);
  const text = messages
    .map((item) => item.text ?? "")
    .filter((part) => part.trim().length > 0)
    .join("\n");
  if (text.length === 0 && !done) return { status: "pending" };
  return { status: "text", text, done };
}
