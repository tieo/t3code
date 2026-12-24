import { describe, expect, it } from "@effect/vitest";
import { extractAgenda, isDecisionQuestion } from "./Extraction.ts";

describe("decision questions", () => {
  it("classifies a turn-ending question as a decision: spans", () => {
    const { spans } = extractAgenda(
      "assistant",
      "All checks pass. Should I deploy now or hold for review?",
    );
    expect(spans).toContainEqual(expect.objectContaining({ kind: "decision" }));
    expect(spans.some((span) => span.kind === "promise")).toBe(false);
  });

  it("keeps announced work a promise, not a decision", () => {
    const { spans } = extractAgenda("assistant", "I will deploy now.");
    expect(spans).toContainEqual(expect.objectContaining({ kind: "promise" }));
    expect(spans.some((span) => span.kind === "decision")).toBe(false);
  });

  it("does not turn underway narration into a decision", () => {
    const { spans } = extractAgenda("assistant", "Running the release build now.");
    expect(spans).toContainEqual(expect.objectContaining({ kind: "promise" }));
    expect(spans.some((span) => span.kind === "decision")).toBe(false);
    expect(isDecisionQuestion("Running the release build now — should I tag it?")).toBe(false);
  });

  it("detects a decision question as the last sentence of a finished turn", () => {
    expect(isDecisionQuestion("All checks pass. Should I ship it or hold?")).toBe(true);
    expect(isDecisionQuestion("I'm running the build. Should I also run the mobile checks?")).toBe(
      true,
    );
    expect(isDecisionQuestion("All checks pass.")).toBe(false);
    expect(isDecisionQuestion("")).toBe(false);
    expect(isDecisionQuestion("Should I ship it? Yes — shipping now.")).toBe(false);
  });
});
