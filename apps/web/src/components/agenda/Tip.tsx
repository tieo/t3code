import type { ReactElement, ReactNode } from "react";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

/** The element's own hover text; it says first what a click does. */
export function Tip({ label, children }: { label: ReactNode; children: ReactElement }) {
  return <SharedTooltipTrigger label={label} render={children} />;
}
