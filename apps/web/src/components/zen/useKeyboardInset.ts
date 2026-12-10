import { useSyncExternalStore } from "react";

function subscribe(listener: () => void) {
  const viewport = window.visualViewport;
  viewport?.addEventListener("resize", listener);
  viewport?.addEventListener("scroll", listener);
  return () => {
    viewport?.removeEventListener("resize", listener);
    viewport?.removeEventListener("scroll", listener);
  };
}

function read() {
  const viewport = window.visualViewport;
  return viewport === null
    ? 0
    : Math.max(0, Math.round(window.innerHeight - viewport.height - viewport.offsetTop));
}

/**
 * How far the soft keyboard covers the page, so the bottom zone can ride on it. Zero off a phone
 * and wherever the browser already resizes the page for the keyboard.
 */
export function useKeyboardInset(enabled: boolean): number {
  const inset = useSyncExternalStore(subscribe, read, () => 0);
  return enabled ? inset : 0;
}
