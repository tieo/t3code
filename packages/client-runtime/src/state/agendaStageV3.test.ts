import { describe, expect, it } from "vite-plus/test";
import {
  EDGE_SWITCH_DP,
  ZOOM_MAX,
  ZOOM_MIN,
  agendaBlockedTarget,
  agendaCall,
  agendaCallStart,
  agendaEdgeSwitch,
  agendaEtaDisplay,
  agendaQueueLater,
  agendaQueuePosition,
  agendaQueueStep,
  agendaAction,
  agendaEdgeOvershoot,
  agendaScopeStep,
  agendaStageOrder,
  agendaThreadStateOf,
  agendaTrackIndex,
  agendaZoomClamp,
  agendaZoomFit,
  agendaZoomStep,
  agendaZoomToggleFit,
} from "./agendaStageV3.ts";

const quote = { threadId: "t1", messageId: "m1", start: 0, end: 1 } as never;

describe("eta display", () => {
  it("shows the stated time as given", () => {
    expect(
      agendaEtaDisplay({ at: "2026-12-17T18:00:00Z", status: "stated", since: null, quote: null }),
    ).toEqual({
      kind: "time",
      at: "2026-12-17T18:00:00Z",
    });
  });
  it("shows late with the new estimate when the owner gave one", () => {
    expect(
      agendaEtaDisplay({
        at: "2026-12-17T18:30:00Z",
        status: "overdue",
        since: "2026-12-17T17:00:00Z",
        quote: null,
      }),
    ).toEqual({ kind: "late", now: "2026-12-17T18:30:00Z" });
  });
  it("shows overdue since while no new estimate exists", () => {
    expect(
      agendaEtaDisplay({ at: null, status: "overdue", since: "2026-12-17T17:00:00Z", quote: null }),
    ).toEqual({
      kind: "overdue",
      since: "2026-12-17T17:00:00Z",
    });
  });
  it("shows asked while the assistant waits, and none without an estimate", () => {
    expect(agendaEtaDisplay({ at: null, status: "asked", since: null, quote: null })).toEqual({
      kind: "asked",
    });
    expect(agendaEtaDisplay({ at: null, status: "none", since: null, quote: null })).toEqual({
      kind: "none",
    });
    expect(agendaEtaDisplay(undefined)).toEqual({ kind: "none" });
    expect(agendaEtaDisplay({ at: null, status: "stated", since: null, quote: null })).toEqual({
      kind: "none",
    });
  });
});

describe("blocked target", () => {
  it("opens the thread of a session, the job of a job, else the quote", () => {
    expect(agendaBlockedTarget({ kind: "session", ref: "t9", label: "x", quote: null })).toEqual({
      kind: "thread",
      threadId: "t9",
    });
    expect(agendaBlockedTarget({ kind: "job", ref: "j1", label: "x", quote })).toEqual({
      kind: "job",
      jobId: "j1",
    });
    expect(agendaBlockedTarget({ kind: "external", ref: null, label: "x", quote })).toEqual({
      kind: "quote",
      quote,
    });
    expect(agendaBlockedTarget({ kind: "user", ref: null, label: "x", quote: null })).toEqual({
      kind: "none",
    });
    expect(agendaBlockedTarget(null)).toEqual({ kind: "none" });
  });
});

describe("zoom", () => {
  it("clamps to 50 to 400 percent and steps by a quarter", () => {
    expect(agendaZoomClamp(0.1)).toBe(ZOOM_MIN);
    expect(agendaZoomClamp(9)).toBe(ZOOM_MAX);
    expect(agendaZoomStep(1, 1)).toBe(1.25);
    expect(agendaZoomStep(0.5, -1)).toBe(0.5);
    expect(agendaZoomStep(4, 1)).toBe(4);
  });
  it("fits the whole page, which may sit below the minimum, and toggles to fill the width", () => {
    const view = { width: 400, height: 300 };
    const page = { width: 800, height: 1200 };
    const fit = agendaZoomFit(view, page);
    expect(fit).toBeCloseTo(0.25);
    expect(agendaZoomToggleFit(fit, view, page)).toBeCloseTo(0.5);
    expect(agendaZoomToggleFit(2, view, page)).toBeCloseTo(0.25);
  });
});

describe("option switching by drag past the edge", () => {
  it("switches only past 70 dp and never picks", () => {
    expect(agendaEdgeSwitch(EDGE_SWITCH_DP)).toBe(0);
    expect(agendaEdgeSwitch(EDGE_SWITCH_DP + 1)).toBe(1);
    expect(agendaEdgeSwitch(-EDGE_SWITCH_DP - 1)).toBe(-1);
    expect(agendaEdgeSwitch(10)).toBe(0);
  });
});

describe("stage order", () => {
  it("puts the recommended option first and keeps the rest in order", () => {
    const rec = { percent: 80, cells: 4 };
    const options = [
      { id: "a", recommendation: null },
      { id: "b", recommendation: rec },
      { id: "c", recommendation: null },
    ];
    expect(agendaStageOrder(options).map((o) => o.id)).toEqual(["b", "a", "c"]);
  });
});

describe("queue", () => {
  const keys = ["a", "b", "c"];
  it("reports position and steps without wrapping", () => {
    expect(agendaQueuePosition(keys, "b")).toEqual({ index: 2, total: 3 });
    expect(agendaQueuePosition(keys, "zz")).toBeNull();
    expect(agendaQueueStep(keys, "b", 1)).toBe("c");
    expect(agendaQueueStep(keys, "c", 1)).toBeNull();
    expect(agendaQueueStep(keys, "a", -1)).toBeNull();
  });
  it("Later moves the item to the end", () => {
    expect(agendaQueueLater(keys, "a")).toEqual(["b", "c", "a"]);
    expect(agendaQueueLater(keys, "zz")).toEqual(keys);
  });
});

describe("conversation orb", () => {
  const live = () => agendaCall(agendaCallStart(), { type: "start" }).state;
  it("starts live, pauses and resumes, types and resumes, ends", () => {
    expect(live()).toEqual({ phase: "live", paused: false, typing: false });
    const paused = agendaCall(live(), { type: "pause" }).state;
    expect(paused).toMatchObject({ paused: true });
    expect(agendaCall(paused, { type: "pause" }).state).toMatchObject({ paused: false });
    const typing = agendaCall(live(), { type: "type" }).state;
    expect(typing).toMatchObject({ typing: true });
    expect(agendaCall(typing, { type: "typed" }).state).toMatchObject({ typing: false });
    expect(agendaCall(live(), { type: "end" }).state).toEqual({ phase: "idle" });
  });
  it("a failure replaces the live call and keeps End reachable", () => {
    const failed = agendaCall(live(), {
      type: "fail",
      cause: "unreachable",
      words: "Cannot reach the host",
    }).state;
    expect(failed).toEqual({
      phase: "failed",
      cause: "unreachable",
      words: "Cannot reach the host",
      pending: false,
    });
    expect(agendaCall(failed, { type: "end" }).state).toEqual({ phase: "idle" });
  });
  it("a first tap that cannot connect fails from idle with the source's words", () => {
    expect(
      agendaCall(agendaCallStart(), {
        type: "fail",
        cause: "mic_denied",
        words: "Microphone access is off",
      }).state,
    ).toEqual({
      phase: "failed",
      cause: "mic_denied",
      words: "Microphone access is off",
      pending: false,
    });
  });
  it("Retry shows pending then live, a second failure keeps the words", () => {
    const failed = agendaCall(live(), {
      type: "fail",
      cause: "call_dropped",
      words: "Call dropped",
    }).state;
    const pending = agendaCall(failed, { type: "retry" }).state;
    expect(pending).toMatchObject({ phase: "failed", pending: true });
    expect(agendaCall(pending, { type: "connected" }).state).toEqual({
      phase: "live",
      paused: false,
      typing: false,
    });
    expect(
      agendaCall(pending, { type: "fail", cause: "call_dropped", words: "Call dropped" }).state,
    ).toMatchObject({
      pending: false,
      words: "Call dropped",
    });
  });
  it("Retry changes nothing while the microphone is denied, allowing starts the call by itself", () => {
    const denied = agendaCall(live(), {
      type: "fail",
      cause: "mic_denied",
      words: "Microphone access is off",
    }).state;
    expect(agendaCall(denied, { type: "retry" }).state).toBe(denied);
    expect(agendaCall(denied, { type: "allowed" }).state).toEqual({
      phase: "live",
      paused: false,
      typing: false,
    });
  });
  it("an idle orb has nothing to end and ignores pause", () => {
    const idle = agendaCallStart();
    expect(agendaCall(idle, { type: "end" }).state).toBe(idle);
    expect(agendaCall(idle, { type: "pause" }).state).toBe(idle);
  });
});

describe("thread chip state", () => {
  it("reads the shell, and an unreadable shell is unknown", () => {
    expect(agendaThreadStateOf(null)).toBe("unknown");
    expect(agendaThreadStateOf({ status: "running", pendingRuntimeRequest: null })).toBe("running");
    expect(agendaThreadStateOf({ status: "running", pendingRuntimeRequest: {} })).toBe(
      "waiting_on_you",
    );
    expect(agendaThreadStateOf({ status: "completed", pendingRuntimeRequest: null })).toBe("done");
    expect(agendaThreadStateOf({ status: "idle", pendingRuntimeRequest: null })).toBe("idle");
    expect(agendaThreadStateOf({ status: "mystery", pendingRuntimeRequest: null })).toBe("unknown");
  });
});

describe("track scrub", () => {
  it("maps a finger position to a tick and clamps", () => {
    expect(agendaTrackIndex(0, 300, 3)).toBe(0);
    expect(agendaTrackIndex(150, 300, 3)).toBe(1);
    expect(agendaTrackIndex(999, 300, 3)).toBe(2);
    expect(agendaTrackIndex(-5, 300, 3)).toBe(0);
    expect(agendaTrackIndex(10, 300, 0)).toBeNull();
  });
});

describe("scope keys", () => {
  const segments = [
    { scope: "chat", disabled: true },
    { scope: "project", disabled: false },
    { scope: "all", disabled: false },
  ] as const;
  it("Left and Right move to the next enabled segment and stop at the ends", () => {
    expect(agendaScopeStep(segments, "all", -1)).toBe("project");
    expect(agendaScopeStep(segments, "project", -1)).toBeNull();
    expect(agendaScopeStep(segments, "project", 1)).toBe("all");
    expect(agendaScopeStep(segments, "all", 1)).toBeNull();
  });
});

describe("edge overshoot", () => {
  it("a page that fits counts the whole drag, either way", () => {
    const fits = { startOffset: 0, endOffset: 0, maxOffset: 0 };
    expect(agendaEdgeOvershoot({ ...fits, translationX: -90 })).toBe(90);
    expect(agendaEdgeOvershoot({ ...fits, translationX: 90 })).toBe(-90);
  });
  it("a zoomed page pans first and counts only what the scroll did not consume", () => {
    expect(
      agendaEdgeOvershoot({ translationX: -200, startOffset: 100, endOffset: 300, maxOffset: 300 }),
    ).toBe(0);
    expect(
      agendaEdgeOvershoot({ translationX: -300, startOffset: 100, endOffset: 300, maxOffset: 300 }),
    ).toBe(100);
    expect(
      agendaEdgeOvershoot({ translationX: -300, startOffset: 0, endOffset: 150, maxOffset: 300 }),
    ).toBe(0);
    expect(
      agendaEdgeOvershoot({ translationX: 120, startOffset: 80, endOffset: 0, maxOffset: 300 }),
    ).toBe(-40);
  });
});

describe("server action state", () => {
  it("is pending at once, ignores a second tap, keeps the failure and retries once", () => {
    const first = agendaAction<string>({ phase: "idle" }, { type: "start" });
    expect(first).toEqual({ state: { phase: "pending" }, run: true });
    expect(agendaAction(first.state, { type: "start" }).run).toBe(false);
    const failed = agendaAction(first.state, { type: "failed", reason: "offline" }).state;
    expect(failed).toEqual({ phase: "failed", reason: "offline" });
    expect(agendaAction(failed, { type: "start" }).run).toBe(false);
    const again = agendaAction(failed, { type: "retry" });
    expect(again).toEqual({ state: { phase: "pending" }, run: true });
    expect(agendaAction(again.state, { type: "done", result: "thread-1" }).state).toEqual({
      phase: "done",
      result: "thread-1",
    });
  });
  it("an answer that arrives with nothing pending changes nothing", () => {
    expect(agendaAction<string>({ phase: "idle" }, { type: "done", result: "x" }).state).toEqual({
      phase: "idle",
    });
  });
});
