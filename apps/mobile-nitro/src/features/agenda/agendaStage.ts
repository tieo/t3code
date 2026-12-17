export const ZOOM_MIN = 50;
export const ZOOM_MAX = 400;
export const ZOOM_STEP = 25;
/** A drag past the page edge by more than this shows the next or previous option's mock. */
export const EDGE_SWIPE_DP = 70;

export const clampZoom = (percent: number) => Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.round(percent)));
export const zoomBy = (percent: number, direction: 1 | -1) => clampZoom(percent + direction * ZOOM_STEP);

export type StageZoom = { readonly percent: number; readonly fit: boolean };
/** The percent control fits the whole page, a second tap fills the stage. */
export function toggleFit(state: StageZoom, fitPercent: number, fillPercent: number): StageZoom {
  return state.fit
    ? { percent: clampZoom(fillPercent), fit: false }
    : { percent: Math.max(1, Math.round(fitPercent)), fit: true };
}

/** Which neighbour a drag past the page edge shows; null inside the threshold. Never picks. */
export function edgeSwipe(overscrollDp: number): "next" | "previous" | null {
  if (overscrollDp > EDGE_SWIPE_DP) return "next";
  if (overscrollDp < -EDGE_SWIPE_DP) return "previous";
  return null;
}

/** The option an offset from the shown one lands on, without wrapping. */
export function neighbourIndex(index: number, count: number, direction: "next" | "previous") {
  return Math.min(count - 1, Math.max(0, index + (direction === "next" ? 1 : -1)));
}

/** Recommended options come first on the stage; ties keep the message's order. */
export function stageOrder<T extends { readonly recommendation: { readonly percent: number | null } | null }>(
  options: readonly T[],
): T[] {
  return options
    .map((option, index) => ({ option, index }))
    .toSorted(
      (a, b) =>
        Number(b.option.recommendation !== null) - Number(a.option.recommendation !== null) ||
        (b.option.recommendation?.percent ?? -1) - (a.option.recommendation?.percent ?? -1) ||
        a.index - b.index,
    )
    .map(({ option }) => option);
}

export type OrbState =
  | { readonly phase: "idle" }
  | { readonly phase: "live"; readonly paused: boolean; readonly typing: boolean; readonly minimised: boolean }
  | { readonly phase: "failed"; readonly reason: "mic_denied" | "unreachable" | "voice_unavailable" | "call_dropped" };
export type OrbEvent =
  | { readonly type: "start" }
  | { readonly type: "type" }
  | { readonly type: "typed" }
  | { readonly type: "pause" }
  | { readonly type: "end" }
  | { readonly type: "minimise" }
  | { readonly type: "restore" }
  | { readonly type: "fail"; readonly reason: "mic_denied" | "unreachable" | "voice_unavailable" | "call_dropped" }
  | { readonly type: "retry" };

export const orbIdle: OrbState = { phase: "idle" };
const live: OrbState = { phase: "live", paused: false, typing: false, minimised: false };

export function orbStep(state: OrbState, event: OrbEvent): OrbState {
  switch (event.type) {
    case "start":
    case "retry":
      return state.phase === "idle" || state.phase === "failed" ? live : state;
    case "end":
      return orbIdle;
    case "fail":
      return state.phase === "idle" ? state : { phase: "failed", reason: event.reason };
    case "type":
      return state.phase === "live" ? { ...state, typing: true } : state;
    case "typed":
      return state.phase === "live" ? { ...state, typing: false } : state;
    case "pause":
      return state.phase === "live" ? { ...state, paused: !state.paused } : state;
    case "minimise":
      return state.phase === "live" ? { ...state, minimised: true } : state;
    case "restore":
      return state.phase === "live" ? { ...state, minimised: false } : state;
  }
}

/** Android Back: keyboard, focused field, mock full screen or viewer, opened item, then the screen. */
export type BackContext = {
  readonly keyboard: boolean;
  readonly field: boolean;
  readonly mockOpen: boolean;
  readonly item: boolean;
  readonly call: "idle" | "live";
};
export function backStep(ctx: BackContext): "keyboard" | "field" | "mock" | "minimise" | "list" | "leave" {
  if (ctx.keyboard) return "keyboard";
  if (ctx.field) return "field";
  if (ctx.mockOpen) return "mock";
  if (ctx.call === "live") return "minimise";
  return ctx.item ? "list" : "leave";
}
