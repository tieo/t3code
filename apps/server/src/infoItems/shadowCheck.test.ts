import { describe, expect, it } from "@effect/vitest";

import {
  isStatusPull,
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
