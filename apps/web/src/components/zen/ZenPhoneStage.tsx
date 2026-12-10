import { useRef, type ReactNode } from "react";

import { zenSwipeResult } from "./zenSwipe";

/**
 * The card on a phone, drawn as a phone app. The content starts at the top and scrolls; the
 * options, the reply and the count row sit in the thumb zone at the bottom. A horizontal drag on
 * the card moves to the next or previous one. This is the one place the phone layout lives.
 */
export function ZenPhoneStage({
  card,
  dock,
  footer,
  onSwipe,
}: {
  card: ReactNode;
  dock: ReactNode;
  /** The bottom row: Back, the count and More. */
  footer: ReactNode;
  onSwipe: (direction: 1 | -1) => void;
}) {
  const surface = useRef<HTMLDivElement | null>(null);
  const drag = useRef<{ x: number; y: number; dx: number; active: boolean } | null>(null);
  const move = (dx: number, settle: boolean) => {
    const element = surface.current;
    if (element === null) return;
    element.style.transition = settle ? "transform 180ms ease-out" : "none";
    element.style.transform = dx === 0 ? "" : `translateX(${dx}px)`;
  };
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-zen-phone="">
      <div
        ref={surface}
        data-zen-scroll=""
        className="min-h-0 flex-1 touch-pan-y overflow-y-auto px-8 pt-3 pb-4"
        onPointerDown={(event) => {
          if (event.pointerType === "mouse") return;
          drag.current = { x: event.clientX, y: event.clientY, dx: 0, active: false };
        }}
        onPointerMove={(event) => {
          const start = drag.current;
          if (start === null) return;
          const dx = event.clientX - start.x;
          if (
            !start.active &&
            Math.abs(dx) > 12 &&
            Math.abs(dx) > Math.abs(event.clientY - start.y)
          )
            start.active = true;
          if (!start.active) return;
          start.dx = dx;
          move(dx, false);
        }}
        onPointerUp={() => {
          const start = drag.current;
          drag.current = null;
          if (start === null || !start.active) return;
          const width = surface.current?.clientWidth ?? 0;
          const result = zenSwipeResult(start.dx, width);
          move(0, true);
          if (result !== 0) onSwipe(result);
        }}
        onPointerCancel={() => {
          drag.current = null;
          move(0, true);
        }}
      >
        {card}
      </div>
      <div className="flex shrink-0 flex-col gap-2 px-4">{dock}</div>
      <div
        className="flex shrink-0 items-center gap-1 px-2 pt-1"
        style={{ paddingBottom: "max(env(safe-area-inset-bottom), 0.5rem)" }}
      >
        {footer}
      </div>
    </div>
  );
}
