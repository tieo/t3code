import { type ReactNode, useEffectEvent, useState } from "react";
import { Directions, Gesture, GestureDetector } from "react-native-gesture-handler";
import { runOnJS } from "react-native-reanimated";

export type AgendaSwipe = { readonly onNext: () => void; readonly onPrevious: () => void };

/**
 * Swipe up on an item's heading for the next item, down for the previous one. Only the heading
 * listens: the context below it scrolls.
 */
export function AgendaSwipeNav(props: {
  readonly swipe: AgendaSwipe;
  readonly children: ReactNode;
}) {
  const next = useEffectEvent(() => props.swipe.onNext());
  const previous = useEffectEvent(() => props.swipe.onPrevious());
  const [gesture] = useState(() =>
    Gesture.Exclusive(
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
    ),
  );
  return <GestureDetector gesture={gesture}>{props.children}</GestureDetector>;
}
