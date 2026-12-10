export interface ZenPlacementInput {
  /** Height of the screen the card sits in, from its very top. */
  readonly viewportHeight: number;
  /** Natural height of the card and its reply together, with the gap between them. */
  readonly unitHeight: number;
  /** The top of the screen the unit may not cover. */
  readonly topInset: number;
}

export interface ZenPlacement {
  /** Distance from the top of the screen to the top of the unit. */
  readonly top: number;
  /** Height the unit takes; shorter than its natural height when the card scrolls. */
  readonly height: number;
  /** The card's content scrolls while the reply and the actions stay in view. */
  readonly scrolls: boolean;
}

/**
 * The card and its reply are one unit, centred on the screen. A growing unit grows up and down
 * equally; once its top reaches the top inset it grows only downward, and once its bottom reaches
 * the screen's bottom the card's content scrolls.
 */
export function zenPlacement({
  viewportHeight,
  unitHeight,
  topInset,
}: ZenPlacementInput): ZenPlacement {
  const top = Math.max(topInset, Math.round((viewportHeight - unitHeight) / 2));
  const room = Math.max(0, viewportHeight - top);
  return unitHeight > room
    ? { top, height: room, scrolls: true }
    : { top, height: unitHeight, scrolls: false };
}
