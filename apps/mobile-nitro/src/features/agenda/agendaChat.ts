export type ChatLine = {
  readonly id: string;
  readonly role: "user" | "assistant";
  readonly text: string;
};
type TurnItem = {
  readonly id: string;
  readonly type: string;
  readonly text?: string | undefined;
  readonly streaming?: boolean | undefined;
};

export const CHAT_LINES = 10;

/** The last messages of the deciding thread, oldest first, for the chat above the decision dock. */
export function lastChatLines(items: readonly TurnItem[], count = CHAT_LINES): ChatLine[] {
  const lines: ChatLine[] = [];
  for (const item of items) {
    const role =
      item.type === "user_message"
        ? "user"
        : item.type === "assistant_message"
          ? "assistant"
          : null;
    const text = item.text?.trim();
    if (role !== null && text) lines.push({ id: item.id, role, text });
  }
  return lines.slice(-count);
}
