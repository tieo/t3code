import { describe, expect, it } from "vite-plus/test";

import {
  buildPendingUserInputAnswers,
  formatUnsentPendingUserInputAnswer,
  isPendingUserInputOptionSelected,
  pendingQuestionPage,
  resolvePendingUserInputAnswer,
  setPendingUserInputCustomAnswer,
  togglePendingUserInputOptionSelection,
} from "./pendingUserInput.ts";

const singleSelectQuestion = {
  id: "scope",
  header: "Scope",
  question: "What should the plan target first?",
  options: [
    { label: "Orchestration-first", description: "Focus on orchestration first" },
    { label: "Node.js", description: "Reuse TypeScript" },
  ],
  multiSelect: false,
} as const;

it("shows one decision at a time and leaves ordinary provider forms together", () => {
  const form = [singleSelectQuestion, { ...singleSelectQuestion, id: "region" }];
  const decisions = form.map((q) => ({ ...q, decision: { context: "Choose the deployment." } }));
  expect(pendingQuestionPage(form, 0)).toEqual({ visible: form, page: null });
  expect(pendingQuestionPage(decisions, 1)).toEqual({
    visible: [decisions[1]],
    page: { index: 1, count: 2 },
  });
  expect(pendingQuestionPage(decisions, 9).visible).toEqual([decisions[0]]);
  expect(pendingQuestionPage(decisions.slice(0, 1), 0).page).toBeNull();
});

it("keeps notes on a decision while changing or clearing the choice", () => {
  const q = { ...singleSelectQuestion, decision: { context: "Select the release scope." } };
  const choice = togglePendingUserInputOptionSelection(q, undefined, "Node.js");
  const typed = setPendingUserInputCustomAnswer(q, choice, "Only on staging");
  expect(isPendingUserInputOptionSelected(q, typed, "Node.js")).toBe(true);
  expect(buildPendingUserInputAnswers([q], { scope: typed })).toEqual({
    scope: "Node.js\nOnly on staging",
  });
  const changed = togglePendingUserInputOptionSelection(q, typed, "Orchestration-first");
  expect(resolvePendingUserInputAnswer(q, changed)).toBe("Orchestration-first\nOnly on staging");
  const cleared = togglePendingUserInputOptionSelection(q, changed, "Orchestration-first");
  expect(resolvePendingUserInputAnswer(q, cleared)).toBe("Only on staging");
  expect(resolvePendingUserInputAnswer(singleSelectQuestion, typed)).toBe("Only on staging");
});

const nativeChoiceQuestion = {
  id: "result",
  header: "Result",
  question: "Which result should be used?",
  options: [
    { value: " first\t", label: "Result", description: "First result" },
    { value: "second", label: "Result", description: "Second result" },
  ],
  allowCustomAnswer: false,
  multiSelect: false,
} as const;

describe("resolvePendingUserInputAnswer", () => {
  it("prefers a custom answer over selected options", () => {
    expect(
      resolvePendingUserInputAnswer(singleSelectQuestion, {
        selectedOptionValues: ["Orchestration-first"],
        customAnswer: "Keep the existing envelope for one release",
      }),
    ).toBe("Keep the existing envelope for one release");
  });

  it("lets an optional text question stay blank", () => {
    const textQuestion = { id: "notes", options: [] };
    expect(resolvePendingUserInputAnswer({ ...textQuestion, required: false }, undefined)).toBe("");
    expect(
      resolvePendingUserInputAnswer({ ...textQuestion, required: false }, { customAnswer: " " }),
    ).toBe("");
    expect(resolvePendingUserInputAnswer(textQuestion, { customAnswer: " " })).toBeNull();
    expect(
      resolvePendingUserInputAnswer({ ...textQuestion, required: true }, { customAnswer: "" }),
    ).toBeNull();
  });
});

describe("togglePendingUserInputOptionSelection", () => {
  it("selects and removes options with the same label independently", () => {
    const question = { ...nativeChoiceQuestion, multiSelect: true };
    const firstSelected = togglePendingUserInputOptionSelection(question, undefined, " first\t");
    const bothSelected = togglePendingUserInputOptionSelection(question, firstSelected, "second");

    expect(buildPendingUserInputAnswers([question], { result: bothSelected })).toEqual({
      result: [" first\t", "second"],
    });

    const limited = { ...question, maxSelections: 1 };
    expect(buildPendingUserInputAnswers([limited], { result: bothSelected })).toBeNull();

    const secondSelected = togglePendingUserInputOptionSelection(
      question,
      bothSelected,
      " first\t",
    );
    expect(buildPendingUserInputAnswers([limited], { result: secondSelected })).toEqual({
      result: ["second"],
    });
  });

  it("submits raw option values and leaves the draft alone for an unknown option", () => {
    const first = togglePendingUserInputOptionSelection(
      nativeChoiceQuestion,
      undefined,
      " first\t",
    );
    expect(isPendingUserInputOptionSelected(nativeChoiceQuestion, first, " first\t")).toBe(true);
    expect(isPendingUserInputOptionSelected(nativeChoiceQuestion, first, "second")).toBe(false);
    expect(buildPendingUserInputAnswers([nativeChoiceQuestion], { result: first })).toEqual({
      result: " first\t",
    });
    expect(togglePendingUserInputOptionSelection(nativeChoiceQuestion, first, "Result")).toBe(
      first,
    );
  });
});

describe("setPendingUserInputCustomAnswer", () => {
  it("rejects arbitrary text when the provider only accepts offered options", () => {
    expect(setPendingUserInputCustomAnswer(nativeChoiceQuestion, undefined, "Other")).toEqual({});
    expect(
      buildPendingUserInputAnswers([nativeChoiceQuestion], { result: { customAnswer: "Other" } }),
    ).toBeNull();
    expect(
      buildPendingUserInputAnswers([nativeChoiceQuestion], {
        result: { selectedOptionValues: ["second"], customAnswer: "stale draft" },
      }),
    ).toEqual({ result: "second" });
  });

  it("captures the question text so a rescued answer keeps its question", () => {
    const draft = setPendingUserInputCustomAnswer(singleSelectQuestion, undefined, "  Node.js  ");
    expect(draft).toEqual({
      customAnswer: "  Node.js  ",
      questionText: "What should the plan target first?",
    });
    expect(formatUnsentPendingUserInputAnswer(draft)).toBe(
      "What should the plan target first?\nNode.js",
    );
    expect(formatUnsentPendingUserInputAnswer({ customAnswer: "Node.js" })).toBe("Node.js");
    expect(formatUnsentPendingUserInputAnswer({ customAnswer: "  " })).toBeNull();
  });
});

const compatQuestion = {
  id: "compat",
  header: "Compat",
  question: "How strict should compatibility be?",
  options: [{ label: "Keep current envelope", description: "Preserve current wire format" }],
  multiSelect: false,
} as const;

describe("buildPendingUserInputAnswers", () => {
  it("returns a canonical answer map for complete prompts", () => {
    expect(
      buildPendingUserInputAnswers([singleSelectQuestion, compatQuestion], {
        scope: { selectedOptionValues: ["Orchestration-first"] },
        compat: { customAnswer: "Keep the current envelope for one release window" },
      }),
    ).toEqual({
      scope: "Orchestration-first",
      compat: "Keep the current envelope for one release window",
    });
  });

  it("answers a multi-select question with no options checked as an empty list", () => {
    const extrasQuestion = {
      id: "extras",
      header: "Extras",
      question: "Which extras do you want?",
      options: [{ label: "Lint" }, { label: "Tests" }, { label: "CI" }],
      multiSelect: true,
    } as const;
    const uncheckedAgain = togglePendingUserInputOptionSelection(
      extrasQuestion,
      togglePendingUserInputOptionSelection(extrasQuestion, undefined, "Lint"),
      "Lint",
    );
    const scope = { selectedOptionValues: ["Node.js"] };

    expect(buildPendingUserInputAnswers([singleSelectQuestion, extrasQuestion], { scope })).toEqual(
      { scope: "Node.js", extras: [] },
    );
    expect(
      buildPendingUserInputAnswers([singleSelectQuestion, extrasQuestion], {
        scope,
        extras: uncheckedAgain,
      }),
    ).toEqual({ scope: "Node.js", extras: [] });
    expect(
      buildPendingUserInputAnswers([singleSelectQuestion, extrasQuestion], { extras: {} }),
    ).toBeNull();
    expect(
      buildPendingUserInputAnswers([singleSelectQuestion, { ...extrasQuestion, required: true }], {
        scope,
      }),
    ).toBeNull();
  });
});

it("keeps missing and malformed selections unanswered after a JSON round trip", () => {
  const questions = ["path", "guide"].map((id) => ({
    id,
    options: [{ label: "Rear" }, { label: "Front" }],
  }));
  const drafts = JSON.parse(
    JSON.stringify({
      path: { selectedOptionValues: ["Rear"] },
      guide: { selectedOptionValues: [undefined, 0, "missing"] },
    }),
  );
  expect(buildPendingUserInputAnswers(questions, drafts)).toBeNull();
});
