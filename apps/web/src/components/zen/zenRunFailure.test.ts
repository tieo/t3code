import type { ThreadDigest } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { zenRunFailureCard } from "./zenRunFailure";

const digest = (runFailure: ThreadDigest["runFailure"] | undefined, status = "failed") =>
  ({ status, ...(runFailure === undefined ? {} : { runFailure }) }) as unknown as ThreadDigest;

describe("zenRunFailureCard", () => {
  it("says a provider error in plain words and keeps the raw message for the full-message view", () => {
    expect(
      zenRunFailureCard(digest({ kind: "providerError", message: "ECONNRESET while reading the response" })),
    ).toEqual({ kind: "providerError", openThread: false, rawMessage: "ECONNRESET while reading the response" });
  });

  it("says an interrupted run stopped before it finished, with a way to the thread", () => {
    expect(zenRunFailureCard(digest({ kind: "interrupted" }))).toEqual({
      kind: "interrupted",
      openThread: true,
      rawMessage: null,
    });
  });

  it("is no card for a usage limit, and none for a digest the model failed", () => {
    expect(zenRunFailureCard(digest({ kind: "usageLimit" }))).toBeNull();
    expect(zenRunFailureCard(digest(undefined))).toBeNull();
    expect(zenRunFailureCard(digest({ kind: "providerError" }, "ready"))).toBeNull();
    expect(zenRunFailureCard(null)).toBeNull();
  });
});
