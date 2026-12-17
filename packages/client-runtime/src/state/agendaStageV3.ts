import type { AgendaItem } from "@t3tools/contracts";

/** Display decisions of the Agenda's item screens, shared by the clients. */

export type AgendaEtaState = NonNullable<AgendaItem["etaState"]>;
export type AgendaEtaDisplay =
  | { readonly kind: "time"; readonly at: string }
  | { readonly kind: "late"; readonly now: string }
  | { readonly kind: "overdue"; readonly since: string | null }
  | { readonly kind: "asked" }
  | { readonly kind: "none" };

/** What an ETA shows. The time is the server's; the client never computes one. */
export function agendaEtaDisplay(eta: AgendaEtaState | undefined): AgendaEtaDisplay {
  if (!eta) return { kind: "none" };
  switch (eta.status) {
    case "stated":
      return eta.at ? { kind: "time", at: eta.at } : { kind: "none" };
    case "overdue":
      return eta.at ? { kind: "late", now: eta.at } : { kind: "overdue", since: eta.since };
    case "asked":
      return { kind: "asked" };
    case "none":
      return { kind: "none" };
  }
}

type BlockedOn = NonNullable<AgendaItem["blockedOn"]>;
export type AgendaBlockedTarget =
  | { readonly kind: "thread"; readonly threadId: string }
  | { readonly kind: "job"; readonly jobId: string }
  | { readonly kind: "quote"; readonly quote: NonNullable<BlockedOn["quote"]> }
  | { readonly kind: "none" };

/** A blocked chip opens its ref, the thread or the job, and its quote where there is no ref. */
export function agendaBlockedTarget(blocked: BlockedOn | null | undefined): AgendaBlockedTarget {
  if (!blocked) return { kind: "none" };
  if (blocked.ref !== null && blocked.kind === "job") return { kind: "job", jobId: blocked.ref };
  if (blocked.ref !== null && blocked.kind === "session") {
    return { kind: "thread", threadId: blocked.ref };
  }
  return blocked.quote ? { kind: "quote", quote: blocked.quote } : { kind: "none" };
}

export const ZOOM_MIN = 0.5;
export const ZOOM_MAX = 4;
export const ZOOM_STEP = 0.25;
/** A drag past a page's edge by more than this shows the next or previous option's mock. */
export const EDGE_SWITCH_DP = 70;

export const agendaZoomClamp = (zoom: number) => Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, zoom));
export const agendaZoomStep = (zoom: number, direction: 1 | -1) =>
  agendaZoomClamp(zoom + direction * ZOOM_STEP);

type Size = { readonly width: number; readonly height: number };
/** The whole page in the viewport; below the minimum where the page is that large. */
export function agendaZoomFit(viewport: Size, page: Size) {
  return Math.min(viewport.width / page.width, viewport.height / page.height);
}
/** The percent control: fit the whole page, and from fit fill the viewport's width. */
export function agendaZoomToggleFit(zoom: number, viewport: Size, page: Size) {
  const fit = agendaZoomFit(viewport, page);
  return Math.abs(zoom - fit) < 0.005 ? viewport.width / page.width : fit;
}

/** -1, 0 or 1: the option a drag past the page edge switches to. It never picks. */
export function agendaEdgeSwitch(overshoot: number): -1 | 0 | 1 {
  if (overshoot > EDGE_SWITCH_DP) return 1;
  if (overshoot < -EDGE_SWITCH_DP) return -1;
  return 0;
}

/** The stage shows the recommended option first. */
export function agendaStageOrder<Option extends { readonly recommendation: unknown }>(
  options: readonly Option[],
) {
  const recommended = options.filter((option) => option.recommendation !== null);
  const rest = options.filter((option) => option.recommendation === null);
  return [...recommended.slice(0, 1), ...recommended.slice(1), ...rest];
}

export function agendaQueuePosition(keys: readonly string[], key: string) {
  const index = keys.indexOf(key);
  return index < 0 ? null : { index: index + 1, total: keys.length };
}
export function agendaQueueStep(keys: readonly string[], key: string, direction: 1 | -1) {
  const index = keys.indexOf(key);
  return index < 0 ? null : (keys[index + direction] ?? null);
}
/** Later: the item returns at the end of the queue. */
export function agendaQueueLater(keys: readonly string[], key: string) {
  return keys.includes(key) ? [...keys.filter((k) => k !== key), key] : [...keys];
}

export type AgendaCallFailure = "mic_denied" | "unreachable" | "voice_unavailable" | "call_dropped";
export type AgendaCallState =
  | { readonly phase: "idle" }
  | { readonly phase: "live"; readonly paused: boolean; readonly typing: boolean }
  | {
      readonly phase: "failed";
      readonly cause: AgendaCallFailure;
      /** The source's own words. */
      readonly words: string;
      readonly pending: boolean;
    };
export type AgendaCallEvent =
  | { readonly type: "start" }
  | { readonly type: "pause" }
  | { readonly type: "type" }
  | { readonly type: "typed" }
  | { readonly type: "end" }
  | { readonly type: "fail"; readonly cause: AgendaCallFailure; readonly words: string }
  | { readonly type: "retry" }
  | { readonly type: "connected" }
  | { readonly type: "allowed" };

export const agendaCallStart = (): AgendaCallState => ({ phase: "idle" });
const LIVE: AgendaCallState = { phase: "live", paused: false, typing: false };

export function agendaCall(
  state: AgendaCallState,
  event: AgendaCallEvent,
): { state: AgendaCallState } {
  switch (event.type) {
    case "start":
      return { state: state.phase === "idle" ? { ...LIVE } : state };
    case "pause":
      return { state: state.phase === "live" ? { ...state, paused: !state.paused } : state };
    case "type":
      return { state: state.phase === "live" ? { ...state, typing: true } : state };
    case "typed":
      return { state: state.phase === "live" ? { ...state, typing: false } : state };
    case "end":
      return { state: state.phase === "idle" ? state : { phase: "idle" } };
    case "fail":
      return { state: { phase: "failed", cause: event.cause, words: event.words, pending: false } };
    case "retry":
      return {
        state:
          state.phase === "failed" && state.cause !== "mic_denied" && !state.pending
            ? { ...state, pending: true }
            : state,
      };
    case "connected":
      return { state: state.phase === "failed" && state.pending ? { ...LIVE } : state };
    case "allowed":
      return {
        state: state.phase === "failed" && state.cause === "mic_denied" ? { ...LIVE } : state,
      };
  }
}

type ThreadRuntime = {
  readonly status: string;
  readonly pendingRuntimeRequest: unknown;
};
/**
 * The chip state of the thread doing a request's work, read from its shell. A thread whose
 * status this client does not know is unknown, never guessed.
 */
export function agendaThreadStateOf(
  shell: ThreadRuntime | null | undefined,
): "running" | "waiting_on_you" | "idle" | "done" | "unknown" {
  if (!shell) return "unknown";
  if (shell.pendingRuntimeRequest) return "waiting_on_you";
  switch (shell.status) {
    case "preparing":
    case "queued":
    case "starting":
    case "running":
    case "waiting":
      return "running";
    case "completed":
      return "done";
    case "idle":
    case "interrupted":
    case "failed":
    case "cancelled":
    case "rolled_back":
      return "idle";
    default:
      return "unknown";
  }
}

/** The tick under a finger on the track, or null when the track holds none. */
export function agendaTrackIndex(x: number, width: number, count: number) {
  if (count <= 0 || width <= 0) return null;
  return Math.min(count - 1, Math.max(0, Math.floor((x / width) * count)));
}

/** The scope a Left or Right key moves to: the next segment that is not disabled, none past either end. */
export function agendaScopeStep<Scope extends string>(
  segments: readonly { readonly scope: Scope; readonly disabled: boolean }[],
  selected: Scope,
  direction: 1 | -1,
): Scope | null {
  const from = segments.findIndex((segment) => segment.scope === selected);
  for (let index = from + direction; index >= 0 && index < segments.length; index += direction) {
    const segment = segments[index];
    if (segment && !segment.disabled) return segment.scope;
  }
  return null;
}

/**
 * How far a horizontal drag went past the page edge, in dp: positive toward the right edge,
 * negative toward the left, zero while the page still scrolled or the drag was not at an edge.
 * What the scroll view consumed is not overshoot, so a zoomed page pans first and an edge drag
 * counts only once the page is at its limit.
 */
export function agendaEdgeOvershoot(drag: {
  readonly translationX: number;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly maxOffset: number;
}) {
  const toward = -drag.translationX;
  const over = toward - (drag.endOffset - drag.startOffset);
  if (toward > 0 && drag.endOffset >= drag.maxOffset - 1) return Math.max(0, over);
  if (toward < 0 && drag.endOffset <= 1) return Math.min(0, over);
  return 0;
}

/** A server action started from a tap: it is pending at once, a second tap starts nothing, a failure keeps its words and Retry. */
export type AgendaActionState<Result = string> =
  | { readonly phase: "idle" }
  | { readonly phase: "pending" }
  | { readonly phase: "failed"; readonly reason: string }
  | { readonly phase: "done"; readonly result: Result };
export type AgendaActionEvent<Result = string> =
  | { readonly type: "start" }
  | { readonly type: "retry" }
  | { readonly type: "done"; readonly result: Result }
  | { readonly type: "failed"; readonly reason: string };

export function agendaAction<Result = string>(
  state: AgendaActionState<Result>,
  event: AgendaActionEvent<Result>,
): { state: AgendaActionState<Result>; run: boolean } {
  switch (event.type) {
    case "start":
      return state.phase === "idle"
        ? { state: { phase: "pending" }, run: true }
        : { state, run: false };
    case "retry":
      return state.phase === "failed"
        ? { state: { phase: "pending" }, run: true }
        : { state, run: false };
    case "done":
      return state.phase === "pending"
        ? { state: { phase: "done", result: event.result }, run: false }
        : { state, run: false };
    case "failed":
      return state.phase === "pending"
        ? { state: { phase: "failed", reason: event.reason }, run: false }
        : { state, run: false };
  }
}
