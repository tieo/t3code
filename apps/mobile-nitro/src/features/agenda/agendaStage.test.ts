import { describe, expect, it } from "@effect/vitest";

import {
  backStep,
  clampZoom,
  edgeSwipe,
  neighbourIndex,
  orbIdle,
  orbStep,
  stageOrder,
  toggleFit,
  zoomBy,
} from "./agendaStage.ts";

describe("mock stage", () => {
  it("zooms 50 to 400 percent in 25 steps", () => {
    expect(clampZoom(10)).toBe(50);
    expect(clampZoom(900)).toBe(400);
    expect(zoomBy(64, 1)).toBe(89);
    expect(zoomBy(50, -1)).toBe(50);
  });
  it("fits below the zoom floor and fills on the second tap", () => {
    const fitted = toggleFit({ percent: 100, fit: false }, 31, 100);
    expect(fitted).toEqual({ percent: 31, fit: true });
    expect(toggleFit(fitted, 31, 100)).toEqual({ percent: 100, fit: false });
  });
  it("shows a neighbour only past 70 dp and never wraps", () => {
    expect(edgeSwipe(70)).toBeNull();
    expect(edgeSwipe(71)).toBe("next");
    expect(edgeSwipe(-71)).toBe("previous");
    expect(neighbourIndex(0, 3, "previous")).toBe(0);
    expect(neighbourIndex(2, 3, "next")).toBe(2);
  });
  it("puts the recommended option first", () => {
    const options = [
      { id: "a", recommendation: null },
      { id: "b", recommendation: { percent: 85 } },
      { id: "c", recommendation: { percent: 40 } },
    ];
    expect(stageOrder(options).map((o) => o.id)).toEqual(["b", "c", "a"]);
  });
});

describe("orb", () => {
  it("runs idle, live, pause, type, end and minimise", () => {
    let state = orbStep(orbIdle, { type: "start" });
    expect(state).toMatchObject({ phase: "live", paused: false });
    state = orbStep(state, { type: "pause" });
    expect(state).toMatchObject({ paused: true });
    state = orbStep(state, { type: "pause" });
    state = orbStep(state, { type: "type" });
    expect(state).toMatchObject({ typing: true });
    state = orbStep(state, { type: "minimise" });
    expect(state).toMatchObject({ minimised: true });
    expect(orbStep(state, { type: "end" })).toEqual(orbIdle);
  });
  it("shows a failure in place and retry rejoins the call; an idle orb has nothing to fail", () => {
    const live = orbStep(orbIdle, { type: "start" });
    const failed = orbStep(live, { type: "fail", reason: "call_dropped" });
    expect(failed).toEqual({ phase: "failed", reason: "call_dropped" });
    expect(orbStep(failed, { type: "retry" })).toMatchObject({ phase: "live" });
    expect(orbStep(orbIdle, { type: "fail", reason: "unreachable" })).toEqual(orbIdle);
  });
});

describe("Android Back order", () => {
  const base = { keyboard: false, field: false, mockOpen: false, item: true, call: "idle" } as const;
  it("goes keyboard, field, mock, then item to list, then leaves", () => {
    expect(backStep({ ...base, keyboard: true, field: true })).toBe("keyboard");
    expect(backStep({ ...base, field: true, mockOpen: true })).toBe("field");
    expect(backStep({ ...base, mockOpen: true })).toBe("mock");
    expect(backStep(base)).toBe("list");
    expect(backStep({ ...base, item: false })).toBe("leave");
    expect(backStep({ ...base, call: "live" })).toBe("minimise");
  });
});

import { agendaStreamOrder } from "./agendaStore.ts";
describe("stream order", () => {
  it("returns a Later item to the end of the queue", () => {
    expect(agendaStreamOrder(["a", "b", "c"], ["a"])).toEqual(["b", "c", "a"]);
    expect(agendaStreamOrder(["a", "b"], ["x", "a"])).toEqual(["b", "a"]);
  });
});
