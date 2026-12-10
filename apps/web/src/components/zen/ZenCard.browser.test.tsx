import {
  setPendingUserInputCustomAnswer,
  togglePendingUserInputOptionSelection,
  type PendingUserInputDraftAnswer,
} from "@t3tools/client-runtime/state/pending-user-input";
import type { ThreadUserInputQuestion } from "@t3tools/client-runtime/state/thread-requests";
import type { ThreadDigest } from "@t3tools/contracts";
import { useEffect, useState } from "react";
import { describe, expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import "../../index.css";

import { ZenCardHeader, ZenDigestBody, ZenDoneButton } from "./ZenCardParts";
import { ZenDock } from "./ZenDock";
import { ZenQuestions, zenAnswerLabel } from "./ZenQuestions";
import { ZenStage } from "./ZenStage";
import { zenDigestView } from "./zenDigest.logic";
import { zenKeyAction, zenNextQuestion } from "./zenKeys";

// The longest agent message of the corpus is 5,881 characters: a table, then paragraphs.
function longMessage(length: number) {
  const table = ["| Model | Cost per scene |", "|---|---|", "| Haiku | $0.11 to $0.24 |"].join(
    "\n",
  );
  const paragraph = "The costs sit in one data file and patches have no estimate yet. ";
  let text = `${table}\n\n`;
  while (text.length < length) text += `${paragraph}${text.length % 7 === 0 ? "\n\n" : ""}`;
  return text.slice(0, length);
}

const digest = {
  status: "ready",
  asks: [],
  blocks: [{ id: "B1", messageId: "m", text: longMessage(5881) }],
  parts: [
    {
      kind: "answer",
      answers: null,
      topic: "Cost",
      headline: "Sonnet for scene redesigns, Opus for the final generation",
      blocks: ["B1"],
      focus: "B1",
      facts: [],
      state: "done",
      user_action: null,
    },
  ],
} as unknown as ThreadDigest;

const threadRef = { environmentId: "e", threadId: "t" } as never;

describe("the card keeps its actions in view", () => {
  it.each([
    { width: 390, height: 844, phone: true },
    { width: 1100, height: 700, phone: false },
  ])("at $width x $height with the longest real message", async (size) => {
    {
      const container = document.createElement("div");
      container.style.cssText = `position:fixed;top:0;left:0;width:${size.width}px;height:${size.height}px;display:flex;flex-direction:column`;
      const view = zenDigestView(digest, () => null)!;
      await using _screen = await render(
        <>
          <div style={{ height: 52, flexShrink: 0 }} />
          <ZenStage
            phone={size.phone}
            card={<ZenDigestBody view={view} threadRef={threadRef} onOpenFull={() => {}} />}
            dock={
              <ZenDock
                phone={size.phone}
                value=""
                onChange={() => {}}
                onSubmit={() => {}}
                placeholder="Reply"
                label="Reply"
                submitLabel="Send"
                actions={<ZenDoneButton phone={size.phone} pending={null} onDone={() => {}} />}
              />
            }
          />
        </>,
        { container },
      );
      const frame = container.getBoundingClientRect();
      const inside = (selector: string) => {
        const box = container.querySelector(selector)!.getBoundingClientRect();
        return box.top >= frame.top && box.bottom <= frame.bottom;
      };
      await expect.poll(() => inside("textarea")).toBe(true);
      expect(inside("[data-zen-primary]")).toBe(true);
      // The card never rises above the bar it sits under.
      const card = container.querySelector("[data-zen-scroll]")!.getBoundingClientRect();
      expect(card.top).toBeGreaterThanOrEqual(frame.top + 52 - 1);
    }
  });
});

const question = (id: string, text: string, labels: string[]): ThreadUserInputQuestion =>
  ({
    id,
    question: text,
    header: text,
    multiSelect: false,
    options: labels.map((label) => ({ label, description: "" })),
  }) as unknown as ThreadUserInputQuestion;
const QUESTIONS = [
  question("q1", "PCIe 3.0 drive at 185 EUR", ["Fine, widen the mandate", "No, drop this SSD"]),
  question("q2", "Dartboard order", ["go: CUESOUL 22 g", "De Decker 24 g"]),
];

/** The card's keys on a real DOM: the resolver and the question block, as ZenView wires them. */
function KeysHarness() {
  const [drafts, setDrafts] = useState<Record<string, PendingUserInputDraftAnswer>>({});
  const [active, setActive] = useState(0);
  const [reply, setReply] = useState("");
  const [sent, setSent] = useState(false);
  const answered = QUESTIONS.map((entry) => zenAnswerLabel(entry, drafts[entry.id]) !== null);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.target instanceof HTMLTextAreaElement) return;
      const action = zenKeyAction(event.key, event.shiftKey, {
        questions: QUESTIONS.map((entry, index) => ({
          options: entry.options.map(() => ({ recommended: false })),
          answered: answered[index]!,
        })),
        active,
        replyHasText: false,
        canGoBack: false,
      });
      if (action === null) return;
      event.preventDefault();
      if (action.type === "pick") {
        const entry = QUESTIONS[action.question]!;
        const value = entry.options[action.option]!.label;
        setDrafts({
          ...drafts,
          [entry.id]: togglePendingUserInputOptionSelection(entry, drafts[entry.id], value),
        });
        setActive(
          zenNextQuestion(
            QUESTIONS.map((_, index) => ({
              answered: index === action.question || answered[index]!,
            })),
            action.question,
          ),
        );
      } else if (action.type === "move") setActive(action.to);
      else if (action.type === "send") setSent(true);
      else if (action.type === "focus-reply") {
        setReply(action.text);
        document.querySelector<HTMLTextAreaElement>("textarea")?.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  });
  return (
    <>
      <ZenDock
        value={reply}
        onChange={setReply}
        onSubmit={() => {}}
        placeholder="Reply"
        label="Reply"
        submitLabel="Send"
        above={
          <ZenQuestions
            questions={QUESTIONS}
            drafts={drafts}
            sending={false}
            disabled={false}
            active={active}
            onActive={setActive}
            onToggle={() => {}}
            onCustomAnswer={(id, text) =>
              setDrafts({
                ...drafts,
                [id]: setPendingUserInputCustomAnswer(QUESTIONS[0]!, drafts[id], text),
              })
            }
            onSend={() => setSent(true)}
          />
        }
      />
      {sent ? <p>sent together</p> : null}
    </>
  );
}

describe("the keys of a card with several decisions", () => {
  it("numbers each question's options from 1, outlines the open one and moves it on an answer", async () => {
    await using screen = await render(<KeysHarness />);
    const options = (id: string) =>
      [...screen.container.querySelectorAll(`[data-zen-question="${id}"] [data-zen-option]`)].map(
        (node) => node.textContent,
      );
    expect(options("q1")[0]).toContain("1");
    expect(
      screen.container.querySelector('[data-zen-question="q1"][data-zen-question-active]'),
    ).not.toBeNull();
    // No "1/2" counters: the outline and the dimmed lines already say which is open.
    expect(screen.container.textContent).not.toMatch(/\b\d\/\d\b/);
    await userEvent.keyboard("1");
    // Answering moves the outline to question 2, whose options also start at 1.
    await expect
      .poll(() =>
        screen.container.querySelector('[data-zen-question="q2"][data-zen-question-active]'),
      )
      .not.toBeNull();
    expect(options("q2")[0]).toContain("1");
    expect(screen.container.querySelector('[data-zen-question-line="q1"]')?.textContent).toContain(
      "Fine, widen the mandate",
    );
    await userEvent.keyboard("2");
    await expect.element(screen.getByRole("button", { name: /Send 2 answers/ })).toBeVisible();
    await userEvent.keyboard("{Enter}");
    await expect.element(screen.getByText("sent together")).toBeVisible();
  });

  it("keeps each title in its own box, open or closed, on one left edge with the options", async () => {
    await using screen = await render(<KeysHarness />);
    const box = (id: string) =>
      screen.container.querySelector<HTMLElement>(`[data-zen-question="${id}"]`)!;
    const title = (id: string) =>
      box(id).querySelector<HTMLElement>("[data-zen-question-title] > span:nth-child(2)")!;
    for (const id of ["q1", "q2"]) {
      const inner = title(id).getBoundingClientRect();
      const outer = box(id).getBoundingClientRect();
      expect(inner.left).toBeGreaterThan(outer.left);
      expect(inner.right).toBeLessThanOrEqual(outer.right);
      expect(inner.top).toBeGreaterThanOrEqual(outer.top);
      expect(inner.bottom).toBeLessThanOrEqual(outer.bottom);
    }
    expect(title("q1").getBoundingClientRect().left).toBe(title("q2").getBoundingClientRect().left);
    // The open question's option text starts on that same edge.
    const optionText = box("q1").querySelector<HTMLElement>(
      "[data-zen-option] > span:nth-child(2)",
    )!;
    expect(optionText.getBoundingClientRect().left).toBe(title("q1").getBoundingClientRect().left);
  });

  it("moves focus into the reply with the letter typed", async () => {
    await using screen = await render(<KeysHarness />);
    await userEvent.keyboard("w");
    const field = screen.container.querySelector("textarea")!;
    await expect.poll(() => field.value).toBe("w");
    expect(document.activeElement).toBe(field);
  });
});

describe("the card header", () => {
  it.each(["NeuBuy", "A project whose name runs on and on, sixty characters long!!"])(
    "stays one line at 412 for the project %s",
    async (title) => {
      const container = document.createElement("div");
      container.style.cssText = "position:fixed;top:0;left:0;width:412px;padding:0 32px";
      const project = {
        environmentId: "e",
        workspaceRoot: "/w",
        title,
        faviconPath: null,
        projectIcon: { kind: "monogram", text: "NB", color: "blue" },
      } as never;
      await using _screen = await render(
        <ZenCardHeader
          project={project}
          since={Date.parse("2026-12-10T20:21:00Z")}
          onOpenProject={() => {}}
          onOpenThread={() => {}}
          more={null}
        />,
        { container },
      );
      const row = container.querySelector("div")!.getBoundingClientRect();
      // One text line of 16 px text: nothing wraps and the topic the title already says is gone.
      expect(row.height).toBeLessThanOrEqual(40);
      const middles = [...container.querySelectorAll("button")].map((button) => {
        const box = button.getBoundingClientRect();
        return Math.round((box.top + box.bottom) / 2);
      });
      expect(new Set(middles).size).toBe(1);
    },
  );
});
