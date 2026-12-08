import { useSyncExternalStore } from "react";
import { KeyboardController, KeyboardEvents } from "react-native-keyboard-controller";

// `useKeyboardState` only flips on willShow and didHide. This follows the will-events so a layout
// that makes room for the keyboard gives it back as soon as hiding starts, and also listens to
// did-events because Android's nonanimated IME resync emits them without a matching will-event.
const subscribers = new Set<() => void>();
let keyboardShowing = KeyboardController.isVisible();
let stopListening: (() => void) | null = null;

function setShowing(next: boolean) {
  if (keyboardShowing === next) return;
  keyboardShowing = next;
  for (const subscriber of subscribers) subscriber();
}

function subscribeKeyboardShowing(onChange: () => void) {
  if (subscribers.size === 0) {
    keyboardShowing = KeyboardController.isVisible();
    const subs = [
      KeyboardEvents.addListener("keyboardWillShow", () => setShowing(true)),
      KeyboardEvents.addListener("keyboardDidShow", () => setShowing(true)),
      KeyboardEvents.addListener("keyboardWillHide", () => setShowing(false)),
      KeyboardEvents.addListener("keyboardDidHide", () => setShowing(false)),
    ];
    stopListening = () => {
      for (const sub of subs) sub.remove();
    };
  }
  subscribers.add(onChange);
  return () => {
    subscribers.delete(onChange);
    if (subscribers.size === 0) {
      stopListening?.();
      stopListening = null;
    }
  };
}
const getKeyboardShowing = () => keyboardShowing;

export function useSoftKeyboardShowing() {
  return useSyncExternalStore(subscribeKeyboardShowing, getKeyboardShowing);
}
