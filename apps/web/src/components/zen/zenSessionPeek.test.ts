import type { ThreadDigest } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { zenSessionSummary } from "./zenSessionPeek";

const digest = (status: string, parts: unknown[], title?: string) =>
  ({ status, title, parts }) as unknown as ThreadDigest;
const part = (kind: string, headline: string) => ({ kind, headline });

describe("zenSessionSummary", () => {
  it("names what the session does by its digest: the title, else the first non-state headline, and its state line", () => {
    expect(
      zenSessionSummary(
        digest(
          "ready",
          [part("state", "Building the shell"), part("result", "Tests pass")],
          "Shell built",
        ),
        "completed",
      ),
    ).toEqual({ headline: "Shell built", state: "Building the shell" });
    expect(zenSessionSummary(digest("ready", [part("result", "Tests pass")]), "completed")).toEqual(
      { headline: "Tests pass", state: "completed" },
    );
  });

  it("falls back to the run's own status without a ready digest, and to unknown with nothing", () => {
    expect(zenSessionSummary(digest("pending", []), "running")).toEqual({
      headline: null,
      state: "running",
    });
    expect(zenSessionSummary(undefined, null)).toEqual({ headline: null, state: null });
  });
});
