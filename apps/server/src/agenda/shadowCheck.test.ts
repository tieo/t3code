import { describe, expect, it } from "@effect/vitest";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts";

import {
  afterCheck,
  checkMayRun,
  initialCheckState,
  isCheckedDriver,
  isStatusPull,
  isTrivialTurn,
  parseShadowVerdict,
  SHADOW_CHECK_INSTRUCTIONS,
  shadowCheckPrompt,
} from "./shadowCheck.ts";

describe("shadow check", () => {
  it("keeps its instructions first, so every turn shares the cached prefix", () => {
    const one = shadowCheckPrompt("Fixed on main.");
    const two = shadowCheckPrompt("Working on it.");
    expect(one.startsWith(SHADOW_CHECK_INSTRUCTIONS)).toBe(true);
    expect(two.startsWith(SHADOW_CHECK_INSTRUCTIONS)).toBe(true);
    expect(one.endsWith(two.slice(two.indexOf("</last_message>")))).toBe(true);
  });

  it.each([
    ["none", { label: "no_miss" }],
    ["None.", { label: "no_miss" }],
    [
      "result: Fixed on main, 0/30 failed after.",
      { label: "miss", inferred: { kind: "result", text: "Fixed on main, 0/30 failed after." } },
    ],
    [
      '"Failure: the deploy could not reach the host"',
      { label: "miss", inferred: { kind: "failure", text: "the deploy could not reach the host" } },
    ],
    [
      '{"transcription": "result: Pushed the CI fix to main."}',
      { label: "miss", inferred: { kind: "result", text: "Pushed the CI fix to main." } },
    ],
    ['{"transcription":"none"}', { label: "no_miss" }],
    ["maybe a result", null],
    ["result:   ", null],
  ])("reads %j", (answer, verdict) => {
    expect(parseShadowVerdict(answer)).toEqual(verdict);
  });

  it.each([
    ["eta?", true],
    ["status", true],
    ["and now?", true],
    ["done?", true],
    ["what is the eta of the release on the second host?", false],
    ["fix the sidebar", false],
  ])("counts %j as a status pull: %s", (text, pull) => {
    expect(isStatusPull(text)).toBe(pull);
  });
});

describe("shadow check backoff", () => {
  const at = (minutes: number) => `2026-12-09T12:${String(minutes).padStart(2, "0")}:00.000Z`;

  it("backs off after a failure, reports once per change of state, and resumes on success", () => {
    let state = initialCheckState;
    expect(checkMayRun(state, at(0))).toBe(true);
    const failed = afterCheck(state, { ok: false, at: at(0) });
    expect(failed.report).toBe("failing");
    state = failed.state;
    expect(checkMayRun(state, at(1))).toBe(false);
    expect(checkMayRun(state, at(6))).toBe(true);
    const again = afterCheck(state, { ok: false, at: at(6) });
    expect(again.report).toBeNull();
    expect(checkMayRun(again.state, at(12))).toBe(false);
    expect(checkMayRun(again.state, at(17))).toBe(true);
    const recovered = afterCheck(again.state, { ok: true, at: at(17) });
    expect(recovered.report).toBe("recovered");
    expect(checkMayRun(recovered.state, at(17))).toBe(true);
    expect(afterCheck(recovered.state, { ok: true, at: at(18) }).report).toBeNull();
  });

  it("never checks a turn of a replay or dev provider", () => {
    expect(isCheckedDriver("devReplay")).toBe(false);
    expect(isCheckedDriver("claudeAgent")).toBe(true);
  });
});

describe("trivial turns", () => {
  const command = { type: "command_execution", input: "ls" } as OrchestrationV2TurnItem;

  it.each([
    ["a one-line answer with no tool call", [], "Sure, on it.", true],
    ["a one-line answer after a tool call", [command], "Done.", false],
    ["a longer answer with no tool call", [], "Fixed.\nThe build passes now.", false],
    ["a one-line answer with blank lines around it", [], "\n  Ok.  \n", true],
  ])("%s: %s", (_name, items, reply, trivial) => {
    expect(isTrivialTurn(items, reply)).toBe(trivial);
  });
});
