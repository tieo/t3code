import type { HeldQueueTone } from "@t3tools/client-runtime/state/held-queue";

// A quiet tone has no entry: a hold that resolves by itself keeps the normal row surface.
const HELD_SURFACE_CLASS: Record<Exclude<HeldQueueTone, "quiet">, string> = {
  warning:
    "bg-warning/[0.075] ring-1 ring-inset ring-warning/30 text-sidebar-foreground hover:bg-warning/[0.11]",
  error:
    "bg-error/[0.085] ring-1 ring-inset ring-error/35 text-sidebar-foreground hover:bg-error/[0.12]",
};

const HELD_ACTIVE_SURFACE_CLASS: Record<Exclude<HeldQueueTone, "quiet">, string> = {
  warning: "bg-warning/[0.16] ring-1 ring-inset ring-warning/60 text-sidebar-foreground",
  error: "bg-error/[0.17] ring-1 ring-inset ring-error/65 text-sidebar-foreground",
};

const HELD_SELECTED_SURFACE_CLASS: Record<Exclude<HeldQueueTone, "quiet">, string> = {
  warning: "bg-warning/[0.13] ring-1 ring-inset ring-warning/50 text-sidebar-foreground",
  error: "bg-error/[0.14] ring-1 ring-inset ring-error/55 text-sidebar-foreground",
};

const HELD_TEXT_CLASS: Record<HeldQueueTone, string> = {
  quiet: "text-muted-foreground",
  warning: "text-warning-foreground",
  error: "text-error-foreground",
};

/** Row surface for a held queue; null leaves the row its normal surface (quiet holds). */
export function heldRowSurfaceClassName(
  tone: HeldQueueTone,
  state: { readonly active: boolean; readonly selected: boolean },
): string | null {
  if (tone === "quiet") return null;
  if (state.active) return HELD_ACTIVE_SURFACE_CLASS[tone];
  return state.selected ? HELD_SELECTED_SURFACE_CLASS[tone] : HELD_SURFACE_CLASS[tone];
}

export function heldTextClassName(tone: HeldQueueTone): string {
  return HELD_TEXT_CLASS[tone];
}
