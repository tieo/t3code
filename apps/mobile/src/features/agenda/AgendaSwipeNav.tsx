import { type ReactNode, useEffectEvent, useState } from "react";
import { Directions, Gesture, GestureDetector } from "react-native-gesture-handler";
import { runOnJS } from "react-native-reanimated";

export type AgendaSwipe = { readonly onNext: () => void; readonly onPrevious: () => void };

/**
 * Swipe left/up for the next item and right/down for the previous one. Scrollable card bodies pass
 * `horizontalOnly` so vertical scrolling stays untouched.
 */
export function AgendaSwipeNav(props: {
  readonly swipe: AgendaSwipe;
  readonly horizontalOnly?: boolean;
  readonly children: ReactNode;
}) {
  const next = useEffectEvent(() => props.swipe.onNext());
  const previous = useEffectEvent(() => props.swipe.onPrevious());
  const horizontalOnly = props.horizontalOnly ?? false;
  const [gesture] = useState(() => {
    const left = Gesture.Fling()
      .direction(Directions.LEFT)
      .onEnd(() => {
        runOnJS(next)();
      });
    const right = Gesture.Fling()
      .direction(Directions.RIGHT)
      .onEnd(() => {
        runOnJS(previous)();
      });
    if (horizontalOnly) {
      return Gesture.Exclusive(left, right);
    }
    return Gesture.Exclusive(
      Gesture.Fling()
        .direction(Directions.UP)
        .onEnd(() => {
          runOnJS(next)();
        }),
      Gesture.Fling()
        .direction(Directions.DOWN)
        .onEnd(() => {
          runOnJS(previous)();
        }),
      left,
      right,
    );
  });
  return <GestureDetector gesture={gesture}>{props.children}</GestureDetector>;
}
