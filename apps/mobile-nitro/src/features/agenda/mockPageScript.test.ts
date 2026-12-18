import { describe, expect, it } from "@effect/vitest";

import { EDGE_SWIPE_DP, ZOOM_MAX, ZOOM_MIN } from "./agendaStage.ts";
import { mockPageScript, parseMockPageMessage } from "./mockPageScript.ts";

describe("mock page script", () => {
  it("carries the stage's zoom bounds and the 70 dp edge threshold", () => {
    const script = mockPageScript(64);
    expect(script).toContain(`${ZOOM_MAX / 100}`);
    expect(script).toContain(`${ZOOM_MIN / 100}`);
    expect(script).toContain(`${EDGE_SWIPE_DP}`);
    expect(script).toContain("64/100");
  });
  it("parses the page's zoom and edge reports and drops everything else", () => {
    expect(parseMockPageMessage('{"t":"zoom","percent":125}')).toEqual({ t: "zoom", percent: 125 });
    expect(parseMockPageMessage('{"t":"edge","dir":"next"}')).toEqual({ t: "edge", dir: "next" });
    expect(parseMockPageMessage('{"t":"edge","dir":"up"}')).toBeNull();
    expect(parseMockPageMessage('{"t":"zoom","percent":"x"}')).toBeNull();
    expect(parseMockPageMessage("not json")).toBeNull();
    expect(parseMockPageMessage("null")).toBeNull();
  });
});
