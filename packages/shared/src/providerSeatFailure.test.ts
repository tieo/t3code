import { describe, expect, it } from "@effect/vitest";

import {
  isSeatFailure,
  SEAT_FAILURE_DRIVERS,
  seatFailureCommonOnlyReason,
} from "./providerSeatFailure.ts";

/** One real text per driver and failure, as the provider or T3 reports it. */
const SEAT_FAILURES: ReadonlyArray<readonly [driver: string, message: string]> = [
  [
    "claudeAgent",
    "Claude Code can't use your Claude subscription, usually because a payment is past due",
  ],
  ["claudeAgent", "Identity verification is required"],
  ["claudeAgent", "OAuth authentication is currently not allowed for this organization"],
  ["claudeAgent", "Failed to authenticate. API Error: 401 Invalid authentication credentials"],
  ["claudeAgent", "Please run /login · Not logged in"],
  ["claudeAgent", "API Error: 401 Credentials expired."],
  ["claudeAgent", "API Error: 401 Invalid API key"],
  ["claudeAgent", "Your credit balance is too low to access the Anthropic API."],
  [
    "claudeAgent",
    "Claude could not authenticate. Sign in to Claude Code in this provider's settings, or run `claude auth login` on this environment's machine, then start a new thread.",
  ],
  [
    "codex",
    "Your access token could not be refreshed because your refresh token was already used. Please log out and sign in again.",
  ],
  ["codex", '401: {"error":{"message":"Incorrect API key provided: sk-test"}}'],
  ["codex", "Your ChatGPT connection expired or was disconnected. Sign in again."],
  ["cursor", "Cursor SDK authentication failed. Check CURSOR_API_KEY."],
  ["antigravity", "Google requires an eligible Antigravity subscription for this account."],
  ["antigravity", "Sign in to Antigravity in Settings before you continue."],
  [
    "acpRegistry",
    "Grok Build sign-in expired or was rejected. Sign in again in provider settings.",
  ],
  ["kiro", "error: not logged in"],
  ["opencode", "Incorrect API key provided: sk-test"],
  ["pi", "Invalid API key"],
  ["muse", "Credentials expired"],
  ["fx", "Please run /login · Not logged in"],
  // The instance itself is gone or switched off.
  ["claudeAgent", "No orchestration provider adapter is registered for seat-secondary."],
  [
    "codex",
    "Provider instance seat-secondary is disabled for this project. Choose another provider or enable it before sending this message.",
  ],
];

describe("isSeatFailure", () => {
  it.each(SEAT_FAILURES)("reads %s's %j as the seat's fault", (driver, message) => {
    expect(isSeatFailure({ message, driver })).toBe(true);
    expect(isSeatFailure({ message })).toBe(true);
  });

  it.each([
    "Claude API rate limit reached. Try again later.",
    "You've hit your usage limit. Try again at 3:00 PM.",
    "API Error: 502 Bad Gateway",
    "Claude API is overloaded (529). Try again shortly.",
    "Connection error.",
    "API Error: 400 prompt is too long: 300000 tokens > 200000 maximum",
    "This thread's request is too large for the provider (HTTP 413)",
    "Provider turn failed.",
    "The model returned an empty answer.",
    "",
  ])("leaves %j to its own reading", (message) => {
    expect(isSeatFailure({ message })).toBe(false);
  });

  it("applies a driver's own rules only to that driver", () => {
    const message = "Cursor SDK authentication failed. Check CURSOR_API_KEY.";
    expect(isSeatFailure({ message, driver: "cursor" })).toBe(true);
    expect(isSeatFailure({ message, driver: "pi" })).toBe(false);
  });

  it("lists every built-in driver, those without text of their own with the reason", () => {
    expect([...SEAT_FAILURE_DRIVERS].toSorted()).toEqual(
      [
        "acpRegistry",
        "antigravity",
        "claudeAgent",
        "codex",
        "cursor",
        "fx",
        "githubCopilot",
        "kiro",
        "muse",
        "opencode",
        "pi",
      ].toSorted(),
    );
    for (const driver of ["fx", "kiro", "muse", "opencode", "pi"]) {
      expect(seatFailureCommonOnlyReason(driver)).toBeTruthy();
    }
    expect(seatFailureCommonOnlyReason("claudeAgent")).toBeUndefined();
  });
});
