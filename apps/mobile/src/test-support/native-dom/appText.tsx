import type { ReactNode } from "react";

export function AppText(props: { children?: ReactNode }) {
  return <span>{props.children}</span>;
}
