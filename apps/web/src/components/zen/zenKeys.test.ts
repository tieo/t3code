import { describe, expect, it } from "vite-plus/test";

import {
  zenKeyAction,
  zenKeyBlocked,
  zenNextQuestion,
  zenTabLabel,
  type ZenKeyContext,
} from "./zenKeys";

const options = (...recommended: boolean[]) => recommended.map((value) => ({ recommended: value }));
const one: ZenKeyContext = {
  questions: [{ options: options(true, false, false), answered: false }],
  active: 0,
  replyHasText: false,
  canGoBack: false,
};
const two: ZenKeyContext = {
  questions: [
    { options: options(false, false), answered: false },
    { options: options(false, false), answered: false },
  ],
  active: 0,
  replyHasText: false,
  canGoBack: false,
};

describe("zenKeyAction", () => {
  it("picks option N of the open question", () => {
    expect(zenKeyAction("2", false, one)).toEqual({ type: "pick", question: 0, option: 1 });
    expect(zenKeyAction("4", false, one)).toBeNull();
  });

  it("picks the starred option on Enter, and does nothing without a star", () => {
    expect(zenKeyAction("Enter", false, one)).toEqual({ type: "pick", question: 0, option: 0 });
    expect(zenKeyAction("Enter", false, two)).toBeNull();
  });

  it("sends once every question is answered", () => {
    const answered = { ...two, questions: two.questions.map((q) => ({ ...q, answered: true })) };
    expect(zenKeyAction("Enter", false, answered)).toEqual({ type: "send" });
  });

  it("moves focus into the reply with the letter typed", () => {
    expect(zenKeyAction("w", false, one)).toEqual({ type: "focus-reply", text: "w" });
  });

  it("numbers the options of every question from 1", () => {
    expect(zenKeyAction("1", false, { ...two, active: 1 })).toEqual({
      type: "pick",
      question: 1,
      option: 0,
    });
  });

  it("moves the outline with Tab, Shift+Tab and the vertical arrows", () => {
    expect(zenKeyAction("Tab", false, two)).toEqual({ type: "move", to: 1 });
    expect(zenKeyAction("Tab", true, { ...two, active: 1 })).toEqual({ type: "move", to: 0 });
    expect(zenKeyAction("ArrowDown", false, two)).toEqual({ type: "move", to: 1 });
    expect(zenKeyAction("ArrowUp", false, two)).toBeNull();
    expect(zenKeyAction("Tab", false, one)).toBeNull();
  });

  it("goes back on Backspace only with an answer on record and an empty reply", () => {
    expect(zenKeyAction("Backspace", false, one)).toBeNull();
    expect(zenKeyAction("Backspace", false, { ...one, canGoBack: true })).toEqual({ type: "back" });
    expect(zenKeyAction("Backspace", false, { ...one, canGoBack: true, replyHasText: true })).toBe(
      null,
    );
  });

  it("opens the board on Escape and steps on the horizontal arrows", () => {
    expect(zenKeyAction("Escape", false, one)).toEqual({ type: "board" });
    expect(zenKeyAction("ArrowRight", false, one)).toEqual({ type: "step", direction: 1 });
    expect(zenKeyAction("ArrowLeft", false, one)).toEqual({ type: "step", direction: -1 });
  });

  it("goes back to the previous question first, then to the last answered card", () => {
    expect(zenKeyAction("Backspace", false, { ...two, active: 1, canGoBack: true })).toEqual({
      type: "move",
      to: 0,
    });
    expect(zenKeyAction("Backspace", false, { ...two, canGoBack: true })).toEqual({ type: "back" });
  });
});

describe("zenNextQuestion", () => {
  it("moves the outline to the next open question, and stays when none is open", () => {
    expect(zenNextQuestion([{ answered: true }, { answered: false }], 0)).toBe(1);
    expect(zenNextQuestion([{ answered: true }, { answered: true }], 0)).toBe(1);
    expect(zenNextQuestion([{ answered: false }, { answered: true }], 1)).toBe(0);
  });
});

describe("zenTabLabel", () => {
  it("takes the header, else the first two words of the ask, and at most two words", () => {
    expect(zenTabLabel("Dartboard order", "Which set?")).toBe("Dartboard order");
    expect(zenTabLabel("", "Which dartboard set should he order?")).toBe("Which dartboard");
    expect(zenTabLabel("PCIe 3.0 drive at 185 EUR", "x")).toBe("PCIe 3.0");
  });
});

describe("zenKeyBlocked", () => {
  const settled = { repeat: false, now: 10_000, shownAt: 1_000 };
  it("ignores a held key", () => {
    expect(zenKeyBlocked({ ...settled, key: "Enter", repeat: true })).toBe(true);
    expect(zenKeyBlocked({ ...settled, key: "2", repeat: true })).toBe(true);
  });

  it("ignores digits and Enter for 400 ms after the card in view changes", () => {
    expect(zenKeyBlocked({ ...settled, key: "Enter", now: 1_399 })).toBe(true);
    expect(zenKeyBlocked({ ...settled, key: "1", now: 1_200 })).toBe(true);
    expect(zenKeyBlocked({ ...settled, key: "Enter", now: 1_400 })).toBe(false);
    // Other keys, such as the arrows, are not held back.
    expect(zenKeyBlocked({ ...settled, key: "ArrowRight", now: 1_100 })).toBe(false);
  });
});
