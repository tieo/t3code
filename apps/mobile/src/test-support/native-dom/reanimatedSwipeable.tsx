import type { ReactNode } from "react";

export type SwipeableMethods = { close: () => void };

export default function ReanimatedSwipeable(props: { children?: ReactNode }) {
  return <>{props.children}</>;
}
