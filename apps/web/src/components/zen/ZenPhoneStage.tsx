import type { ReactNode } from "react";

/**
 * The card on a phone: the card scrolls, the reply and actions sit anchored at the bottom. This
 * is the one place the phone layout lives, so the phone design replaces it without touching the
 * desktop stage.
 */
export function ZenPhoneStage({ card, dock }: { card: ReactNode; dock: ReactNode }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="min-h-0 flex-1 overflow-y-auto px-5 pt-3 pb-4" data-zen-scroll="">
        {card}
      </div>
      <div className="shrink-0 px-3 pb-3">{dock}</div>
    </div>
  );
}
