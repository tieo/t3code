import type { ReactNode } from "react";

const chain: object = new Proxy(() => chain, { get: () => chain, apply: () => chain });
export const Gesture = new Proxy({}, { get: () => () => chain });
export const Directions = { UP: 1, DOWN: 2, LEFT: 4, RIGHT: 8 };
export function GestureDetector(props: { children?: ReactNode }) {
  return <>{props.children}</>;
}
