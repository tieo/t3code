export interface ZenKeyQuestion {
  readonly options: ReadonlyArray<{ readonly recommended: boolean }>;
  readonly answered: boolean;
}

export interface ZenKeyContext {
  /** The questions of the card's open request; empty when the card asks none. */
  readonly questions: ReadonlyArray<ZenKeyQuestion>;
  /** The open question, outlined on the card. */
  readonly active: number;
  /** The reply field has focus and holds text, so Backspace edits it. */
  readonly replyHasText: boolean;
  /** An answer was given this session, so there is a card to return to. */
  readonly canGoBack: boolean;
}

export type ZenKeyAction =
  | { readonly type: "pick"; readonly question: number; readonly option: number }
  | { readonly type: "send" }
  | { readonly type: "focus-reply"; readonly text: string }
  | { readonly type: "move"; readonly to: number }
  | { readonly type: "step"; readonly direction: 1 | -1 }
  | { readonly type: "back" }
  | { readonly type: "board" };

/** What a key does on the card at rest, outside every field. Null is no action, on purpose. */
export function zenKeyAction(
  key: string,
  shift: boolean,
  context: ZenKeyContext,
): ZenKeyAction | null {
  const { questions, active } = context;
  const question = questions[active];
  if (/^[1-9]$/.test(key)) {
    const option = Number(key) - 1;
    return question !== undefined && option < question.options.length
      ? { type: "pick", question: active, option }
      : null;
  }
  switch (key) {
    case "Enter": {
      if (questions.length > 0 && questions.every((entry) => entry.answered))
        return { type: "send" };
      const starred = question?.options.findIndex((option) => option.recommended) ?? -1;
      return starred === -1 ? null : { type: "pick", question: active, option: starred };
    }
    case "Tab":
    case "ArrowDown":
    case "ArrowUp": {
      if (questions.length < 2) return null;
      const forward = key === "ArrowDown" || (key === "Tab" && !shift);
      const to = Math.min(questions.length - 1, Math.max(0, active + (forward ? 1 : -1)));
      return to === active ? null : { type: "move", to };
    }
    case "ArrowRight":
    case "ArrowLeft": {
      const forward = key === "ArrowRight";
      // With several questions the horizontal arrows move between their tabs.
      if (questions.length > 1) {
        const to = Math.min(questions.length - 1, Math.max(0, active + (forward ? 1 : -1)));
        return to === active ? null : { type: "move", to };
      }
      return { type: "step", direction: forward ? 1 : -1 };
    }
    case "Backspace":
      return context.canGoBack && !context.replyHasText ? { type: "back" } : null;
    case "Escape":
      return { type: "board" };
    default:
      return /^\p{L}$/u.test(key) ? { type: "focus-reply", text: key } : null;
  }
}

/** The question the outline moves to once `picked` is answered: the next open one, else it stays. */
export function zenNextQuestion(
  questions: ReadonlyArray<{ readonly answered: boolean }>,
  picked: number,
): number {
  for (let offset = 1; offset < questions.length; offset++) {
    const index = (picked + offset) % questions.length;
    if (!questions[index]!.answered) return index;
  }
  return picked;
}

/** The short label of a question's tab: its own header, else the first two words of its ask. */
export function zenTabLabel(header: string, ask: string): string {
  const words = (header.trim().length > 0 ? header : ask).trim().split(/\s+/);
  return words.slice(0, 2).join(" ");
}

const CARD_CHANGE_PAUSE_MS = 400;

/**
 * A held key, or a digit or Enter pressed within 400 ms of the card in view changing, answers
 * nothing: a held Enter would otherwise answer the next card unread.
 */
export function zenKeyBlocked(input: {
  readonly repeat: boolean;
  readonly key: string;
  readonly now: number;
  /** When the card in view last changed. */
  readonly shownAt: number;
}): boolean {
  if (input.repeat) return true;
  return (
    (/^[1-9]$/.test(input.key) || input.key === "Enter") &&
    input.now - input.shownAt < CARD_CHANGE_PAUSE_MS
  );
}
