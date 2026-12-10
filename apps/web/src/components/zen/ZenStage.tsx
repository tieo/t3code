import { useLayoutEffect, useRef, useState, type ReactNode } from "react";

import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { ZenPhoneStage } from "./ZenPhoneStage";
import { zenPlacement } from "./zenPlacement";

const GAP = 16;

interface Measured {
  readonly regionTop: number;
  readonly regionHeight: number;
  readonly card: number;
  readonly dock: number;
}

/**
 * The card and its reply as one unit, centred between the top and the bottom of the screen, as
 * `zenPlacement` rules. The card's own height and the dock's are read from content that does not
 * depend on the unit's height, so the placement never feeds back into what it measures.
 */
export function ZenStage({
  card,
  dock,
  phone,
  footer,
  onSwipe,
}: {
  card: ReactNode;
  dock: ReactNode;
  phone: boolean;
  /** Phone only: the bottom row of Back, the count and More. */
  footer?: ReactNode;
  onSwipe?: (direction: 1 | -1) => void;
}) {
  if (phone)
    return (
      <ZenPhoneStage card={card} dock={dock} footer={footer} onSwipe={onSwipe ?? (() => {})} />
    );
  return <ZenDesktopStage card={card} dock={dock} />;
}

function ZenDesktopStage({ card, dock }: { card: ReactNode; dock: ReactNode }) {
  const region = useRef<HTMLDivElement | null>(null);
  const cardContent = useRef<HTMLDivElement | null>(null);
  const dockBox = useRef<HTMLDivElement | null>(null);
  const [measured, setMeasured] = useState<Measured | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- sizes of the page's own elements come from the layout engine, read before paint and on every resize
  useLayoutEffect(() => {
    const read = () => {
      const area = region.current;
      const content = cardContent.current;
      const dockElement = dockBox.current;
      if (area === null || content === null || dockElement === null) return;
      const next: Measured = {
        regionTop: Math.round(area.getBoundingClientRect().top),
        regionHeight: area.clientHeight,
        card: content.offsetHeight,
        dock: dockElement.offsetHeight,
      };
      setMeasured((previous) =>
        previous !== null &&
        previous.regionTop === next.regionTop &&
        previous.regionHeight === next.regionHeight &&
        previous.card === next.card &&
        previous.dock === next.dock
          ? previous
          : next,
      );
    };
    read();
    const elements = [region.current, cardContent.current, dockBox.current].filter(
      (element) => element !== null,
    );
    return observeResize(elements, read);
  }, []);

  const placement =
    measured === null
      ? null
      : zenPlacement({
          viewportHeight: measured.regionTop + measured.regionHeight,
          unitHeight: measured.card + GAP + measured.dock,
          topInset: measured.regionTop,
        });

  return (
    <div ref={region} className="relative min-h-0 flex-1 overflow-hidden" data-zen-stage="">
      <div
        data-zen-unit=""
        className={cn(
          "absolute inset-x-0 mx-auto flex w-[min(680px,calc(100%-48px))] flex-col",
          placement === null && "invisible",
        )}
        style={
          placement === null || measured === null
            ? undefined
            : { top: placement.top - measured.regionTop, height: placement.height }
        }
      >
        <div
          data-zen-scroll=""
          className={cn("min-h-0", placement?.scrolls ? "flex-1 overflow-y-auto" : "shrink-0")}
        >
          <div ref={cardContent}>{card}</div>
        </div>
        <div ref={dockBox} className="shrink-0" style={{ marginTop: GAP }}>
          {dock}
        </div>
      </div>
    </div>
  );
}
