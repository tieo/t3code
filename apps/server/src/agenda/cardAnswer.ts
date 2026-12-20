export const CARD_ANSWER_PREFIX = "message:info-answer:";

// Dispatch binds the reply to its exact card even after that card leaves the open list.
export function cardAnswerTarget(messageId: string) {
  return messageId.startsWith(CARD_ANSWER_PREFIX)
    ? messageId.slice(CARD_ANSWER_PREFIX.length)
    : null;
}
