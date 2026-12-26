import { describe, expect, it } from "@effect/vitest";

import { orbViewOf } from "./orbView.ts";

describe("orb view", () => {
  it("shows only what the call driver reports", () => {
    expect(orbViewOf({ phase: "idle", failure: null })).toEqual({ kind: "idle" });
    expect(orbViewOf({ phase: "ended", failure: null })).toEqual({ kind: "idle" });
    expect(orbViewOf({ phase: "paused", failure: null })).toMatchObject({
      kind: "live",
      paused: true,
    });
    expect(orbViewOf({ phase: "typing", failure: null })).toMatchObject({
      kind: "live",
      typing: true,
    });
    expect(orbViewOf({ phase: "starting", failure: null })).toMatchObject({
      kind: "live",
      pending: true,
    });
    expect(orbViewOf({ phase: "thinking", failure: null })).toMatchObject({
      kind: "live",
      pending: false,
    });
    expect(
      orbViewOf({
        phase: "failed",
        failure: { kind: "mic_denied", message: "Microphone access is off" },
      }),
    ).toEqual({ kind: "failed", reason: "mic_denied", message: "Microphone access is off" });
  });
});
