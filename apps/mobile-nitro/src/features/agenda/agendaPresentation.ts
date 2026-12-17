import type { AgendaItem, AgendaLineStatus } from "@t3tools/contracts";
import type {
  AgendaBlockedOn,
  AgendaSectionV3,
  AgendaThreadChip,
  AgendaThreadState,
} from "@t3tools/client-runtime/state/agenda-v3";

type EtaState = NonNullable<AgendaItem["etaState"]>;

/** What a request row shows for its estimate; the client never computes a time. */
export type AgendaEtaDisplay =
  | { readonly kind: "time"; readonly at: string }
  | { readonly kind: "late"; readonly at: string }
  | { readonly kind: "overdue"; readonly since: string }
  | { readonly kind: "asked" }
  | { readonly kind: "none" };

/**
 * `stated` with a `since` is an estimate given after the first one lapsed ("late, now 18:30");
 * `overdue` is a lapsed estimate with no new one.
 */
export function agendaEtaDisplay(eta: EtaState | undefined): AgendaEtaDisplay {
  if (!eta) return { kind: "none" };
  switch (eta.status) {
    case "stated":
      if (eta.at === null) return { kind: "none" };
      return eta.since === null ? { kind: "time", at: eta.at } : { kind: "late", at: eta.at };
    case "overdue":
      return eta.since === null ? { kind: "none" } : { kind: "overdue", since: eta.since };
    case "asked":
      return { kind: "asked" };
    case "none":
      return { kind: "none" };
  }
}

export const etaIsWarning = (display: AgendaEtaDisplay) =>
  display.kind === "late" || display.kind === "overdue";

/** One icon per line state, so an unverified, failing or deferred line never reads as open or done. */
export const LINE_ICON = {
  open: "circle",
  claimed: "checkmark.circle",
  met: "checkmark.circle.fill",
  rejected: "xmark.circle",
  waived: "slash.circle",
  failing: "exclamationmark.triangle",
  unverified: "circle.dashed",
  deferred: "calendar.badge.clock",
} as const satisfies Record<AgendaLineStatus, string>;

const BLOCKED_ICON = {
  user: "person.fill",
  session: "bubble.left.and.bubble.right",
  external: "globe",
  job: "timer",
} as const;

export type AgendaBlockedChip = {
  readonly icon: (typeof BLOCKED_ICON)[keyof typeof BLOCKED_ICON];
  readonly label: string;
  /** Tapping opens the ref, else the quoted message, else nothing. */
  readonly target: "ref" | "quote" | "none";
};

export function agendaBlockedChip(blockedOn: AgendaBlockedOn | null): AgendaBlockedChip | null {
  if (!blockedOn) return null;
  return {
    icon: BLOCKED_ICON[blockedOn.kind],
    label: blockedOn.label,
    target: blockedOn.ref !== null ? "ref" : blockedOn.quote !== null ? "quote" : "none",
  };
}

type ThreadChipStyle = { readonly icon: string; readonly tone: "mint" | "gold" | "grey" };
const THREAD_STYLE: Record<AgendaThreadState, ThreadChipStyle> = {
  running: { icon: "play.fill", tone: "mint" },
  waiting_on_you: { icon: "hand.tap", tone: "gold" },
  idle: { icon: "pause.fill", tone: "grey" },
  done: { icon: "checkmark.circle", tone: "mint" },
};

export type AgendaThreadChipView =
  | {
      readonly kind: "thread";
      readonly icon: string;
      readonly tone: ThreadChipStyle["tone"];
      readonly state: Exclude<AgendaThreadChip["state"], "none">;
    }
  | { readonly kind: "start" };

export function agendaThreadChipView(chip: AgendaThreadChip): AgendaThreadChipView {
  if (chip.startable) return { kind: "start" };
  if (chip.state === "unknown") {
    return { kind: "thread", icon: "clock.badge.exclamationmark", tone: "grey", state: "unknown" };
  }
  return { kind: "thread", ...THREAD_STYLE[chip.state], state: chip.state };
}

type ShellStatus = {
  readonly hasPendingApprovals: boolean;
  readonly hasPendingUserInput: boolean;
  readonly latestRun: { readonly status: string } | null;
  readonly settledAt: string | null;
  readonly settledOverride: "settled" | "active" | null;
};
const BUSY = new Set(["preparing", "queued", "starting", "running", "waiting"]);

/** The thread state a chip shows, read from the thread's own shell. */
export function agendaThreadStateOf(shell: ShellStatus): AgendaThreadState {
  if (shell.hasPendingApprovals || shell.hasPendingUserInput) return "waiting_on_you";
  if (shell.latestRun && BUSY.has(shell.latestRun.status)) return "running";
  const settled =
    shell.settledOverride === "settled" ||
    (shell.settledOverride === null && shell.settledAt !== null);
  return settled ? "done" : "idle";
}

/** The head of a section: its decision count and its step count (requests and acts). */
export function agendaSectionCounts(section: Pick<AgendaSectionV3, "counts">) {
  return { decisions: section.counts.decide, steps: section.counts.request + section.counts.act };
}

export type AgendaTrackMark =
  | { readonly kind: "tick"; readonly key: string; readonly lit: boolean }
  | { readonly kind: "block"; readonly section: string };

/** One tick per item that needs the user, then one block per later section; the first visible tick is lit. */
export function agendaTrackMarks(
  track: { readonly ticks: readonly string[]; readonly blocks: readonly string[] },
  firstVisibleKey: string | null,
): AgendaTrackMark[] {
  const lit = track.ticks.includes(firstVisibleKey ?? "")
    ? firstVisibleKey
    : (track.ticks[0] ?? null);
  return [
    ...track.ticks.map((key) => ({ kind: "tick" as const, key, lit: key === lit })),
    ...track.blocks.map((section) => ({ kind: "block" as const, section })),
  ];
}

/** Scope segments wrap below the header at 320 dp; at 411 dp the list shows labels and an item shows icons. */
export const AGENDA_COMPACT_WIDTH = 360;
export const SCOPE_ICONS = { chat: "bubble.left", project: "folder", all: "globe" } as const;
