import {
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
import { ZenCornerCount } from "./ZenCorner";
import { ZenDock } from "./ZenDock";
import { ZenOption } from "./ZenOption";
import { ZenProgress } from "./ZenItemParts";
import { ZenSentDock, ZenSentLines } from "./ZenSentCard";
import { ZenSessionPeek, ZenTargetChip, ZenTargetPicker } from "./ZenTargetPicker";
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
    header: text.split(" ").slice(0, 2).join(" "),
    multiSelect: false,
    options: labels.map((label) => ({ label, description: "" })),
  }) as unknown as ThreadUserInputQuestion;
const QUESTIONS = [
  question("q1", "PCIe 3.0 drive at 185 EUR", ["Fine, widen the mandate", "No, drop this SSD"]),
  question("q2", "Dartboard order", ["go: CUESOUL 22 g", "De Decker 24 g"]),
];

/** A card with decisions as ZenItem builds it: the ask in the card, the options on the reply. */
function DecisionHarness({
  phone = false,
  questions = QUESTIONS,
}: {
  phone?: boolean;
  questions?: ThreadUserInputQuestion[];
}) {
  const [drafts, setDrafts] = useState<Record<string, PendingUserInputDraftAnswer>>({});
  const [active, setActive] = useState(0);
  const [reply, setReply] = useState("");
  const [sent, setSent] = useState(false);
  const answered = questions.map((entry) => zenAnswerLabel(entry, drafts[entry.id]) !== null);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.target instanceof HTMLTextAreaElement) return;
      const action = zenKeyAction(event.key, {
        questions: questions.map((entry, index) => ({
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
        const entry = questions[action.question]!;
        const value = entry.options[action.option]!.label;
        setDrafts({
          ...drafts,
          [entry.id]: togglePendingUserInputOptionSelection(entry, drafts[entry.id], value),
        });
        setActive(
          zenNextQuestion(
            questions.map((_, index) => ({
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
  const shared = {
    questions,
    drafts,
    sending: false,
    disabled: false,
    active,
    phone,
    onToggle: () => {},
    onCustomAnswer: () => {},
    onSend: () => setSent(true),
  };
  return (
    <>
      <ZenStage
        phone={phone}
        card={<ZenQuestions part="ask" {...shared} />}
        dock={
          <ZenDock
            phone={phone}
            value={reply}
            onChange={setReply}
            onSubmit={() => {}}
            placeholder="Reply"
            label="Reply"
            submitLabel="Send"
            above={<ZenQuestions part="options" {...shared} />}
          />
        }
      />
      {sent ? <p>sent together</p> : null}
    </>
  );
}

const tall = (width: number, height: number) => {
  const container = document.createElement("div");
  container.style.cssText = `position:fixed;top:0;left:0;width:${width}px;height:${height}px;display:flex;flex-direction:column`;
  return container;
};

describe("the context missing mark", () => {
  const header = (contextMissing?: ReadonlyArray<string>) => (
    <ZenCardHeader
      project={null}
      since={Date.parse("2026-12-10T20:21:00Z")}
      onOpenProject={() => {}}
      onOpenThread={() => {}}
      contextMissing={contextMissing}
      more={null}
    />
  );

  it("sits beside the time, small and grey, and only when terms are missing", async () => {
    {
      await using screen = await render(header(["your mandate", "Dealer"]));
      const mark = screen.container.querySelector("[data-zen-context-missing]");
      const time = screen.container.querySelector("time");
      expect(mark?.getAttribute("aria-label")).toBe("Context missing");
      expect(mark!.compareDocumentPosition(time!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(mark!.getBoundingClientRect().width).toBeLessThanOrEqual(28);
      expect(mark!.className).toContain("text-muted-foreground");
    }
    for (const none of [undefined, []]) {
      await using screen = await render(header(none));
      expect(screen.container.querySelector("[data-zen-context-missing]")).toBeNull();
    }
  });

  it("opens a popover with the terms on a click, and closes it on a second", async () => {
    await using screen = await render(header(["your mandate", "Dealer"]));
    const mark = screen.container.querySelector<HTMLElement>("[data-zen-context-missing]")!;
    expect(document.querySelector("[data-zen-context-missing-terms]")).toBeNull();
    await userEvent.click(mark);
    await expect
      .poll(() =>
        [...(document.querySelectorAll("[data-zen-context-missing-terms] li") ?? [])].map(
          (item) => item.textContent,
        ),
      )
      .toEqual(["your mandate", "Dealer"]);
    await userEvent.click(mark);
    await expect.poll(() => document.querySelector("[data-zen-context-missing-terms]")).toBeNull();
  });

  it("lists the missing terms on hover", async () => {
    await using screen = await render(header(["your mandate", "Dealer"]));
    await userEvent.hover(screen.container.querySelector("[data-zen-context-missing]")!);
    await expect
      .poll(() => document.body.textContent)
      .toContain("Not explained on this card: your mandate, Dealer");
  });
});

describe("an empty context", () => {
  it("renders no context line, whether it is empty or blank", async () => {
    for (const context of ["", "   "]) {
      const view = zenDigestView(
        {
          status: "ready",
          context,
          title: "Drive is on the way",
          parts: [
            {
              kind: "result",
              answers: null,
              headline: "Ordered",
              focus: null,
              facts: [],
              user_action: null,
              state: "done",
            },
          ],
          asks: [],
          blocks: [],
        } as unknown as ThreadDigest,
        () => null,
      )!;
      await using screen = await render(
        <ZenDigestBody view={view} threadRef={{} as never} onOpenFull={() => {}} />,
      );
      expect(screen.container.querySelector("[data-zen-context]")).toBeNull();
      expect(screen.container.querySelector("h2")?.textContent).toBe("Drive is on the way");
    }
  });
});

describe("what each question is for", () => {
  const purposes = {
    q1: "To pick the NAS cache drive you asked for",
    q2: "To finish the dartboard order from Dec 6",
  };
  const show = (active: number) => (
    <ZenQuestions
      part="ask"
      questions={QUESTIONS}
      purposes={purposes}
      drafts={{}}
      sending={false}
      disabled={false}
      active={active}
      onToggle={() => {}}
      onCustomAnswer={() => {}}
      onSend={() => {}}
    />
  );

  it("shows the open question's own for as a quiet line above its ask", async () => {
    for (const [active, id] of [
      [0, "q1"],
      [1, "q2"],
    ] as const) {
      await using screen = await render(show(active), { container: tall(900, 500) });
      const root = screen.container;
      const line = root.querySelector("[data-zen-for]");
      const ask = root.querySelector("[data-zen-ask]");
      expect(line?.textContent).toBe(purposes[id]);
      expect(line!.compareDocumentPosition(ask!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      // The other question's for is never on this card.
      expect(root.textContent).not.toContain(purposes[id === "q1" ? "q2" : "q1"]);
    }
  });

  it("shows the card context above the title of a card without a question", async () => {
    const view = zenDigestView(
      {
        status: "ready",
        context: "For your request cheap 2 TB NVMe",
        title: "Drive is on the way",
        parts: [
          {
            kind: "result",
            answers: null,
            headline: "Ordered",
            focus: null,
            facts: [],
            user_action: null,
            state: "done",
          },
        ],
        asks: [],
        blocks: [],
      } as unknown as ThreadDigest,
      () => null,
    )!;
    await using screen = await render(
      <ZenDigestBody view={view} threadRef={{} as never} onOpenFull={() => {}} />,
    );
    const root = screen.container;
    const context = root.querySelector("[data-zen-context]");
    const title = root.querySelector("h2");
    expect(context?.textContent).toBe("For your request cheap 2 TB NVMe");
    expect(
      context!.compareDocumentPosition(title!) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });
});

describe("a card with several decisions, one at a time", () => {
  it("shows no tabs or chips, numbers options from 1 and names what comes next only while one follows", async () => {
    await using screen = await render(<DecisionHarness />, { container: tall(1100, 700) });
    const root = screen.container;
    expect(root.querySelector('[role="tab"], [role="tablist"], [data-zen-tab]')).toBeNull();
    // No "1/2" counters and no "Not answered".
    expect(root.textContent).not.toMatch(/\b\d\/\d\b/);
    expect(root.textContent).not.toContain("Not answered");
    expect(root.querySelector("[data-zen-ask]")?.textContent).toBe("PCIe 3.0 drive at 185 EUR");
    // "Next:" names what follows in the bottom row beside the count, never above the options.
    expect(root.querySelector("[data-zen-options]")?.textContent).not.toContain("Next:");
    expect(root.querySelector("[data-zen-ask-block]")?.textContent).not.toContain("Next:");
    expect(root.querySelectorAll("[data-zen-option]")).toHaveLength(2);
    await userEvent.keyboard("1");
    // The next question replaces it, its options start at 1, and nothing follows it.
    await expect
      .poll(() => root.querySelector("[data-zen-ask]")?.textContent)
      .toBe("Dartboard order");
    expect(root.querySelectorAll("[data-zen-option]")).toHaveLength(2);
    await userEvent.keyboard("2");
    // The last answer shows the send, which replaces the options.
    await expect.element(screen.getByRole("button", { name: /Send 2 answers/ })).toBeVisible();
    expect(root.querySelectorAll("[data-zen-option]")).toHaveLength(0);
    await userEvent.keyboard("{Enter}");
    await expect.element(screen.getByText("sent together")).toBeVisible();
  });

  it("names the next question in the bottom row beside the count", async () => {
    await using screen = await render(
      <ZenCornerCount
        left={4}
        canGoBack={false}
        onBoard={() => {}}
        onBack={() => {}}
        next="Dartboard order"
      />,
    );
    expect(screen.container.querySelector("[data-zen-next]")?.textContent).toBe(
      "Next: Dartboard order",
    );
  });

  it("goes back to the previous question with his answer shown", async () => {
    await using screen = await render(<DecisionHarness />, { container: tall(1100, 700) });
    const root = screen.container;
    await userEvent.keyboard("2");
    await expect
      .poll(() => root.querySelector("[data-zen-ask]")?.textContent)
      .toBe("Dartboard order");
    await userEvent.keyboard("{Backspace}");
    await expect
      .poll(() => root.querySelector("[data-zen-ask]")?.textContent)
      .toBe("PCIe 3.0 drive at 185 EUR");
    const picked = root.querySelectorAll('[data-zen-option][aria-pressed="true"]');
    expect(picked).toHaveLength(1);
    expect(picked[0]?.textContent).toContain("No, drop this SSD");
  });

  it("moves focus into the reply with the letter typed", async () => {
    await using screen = await render(<DecisionHarness />, { container: tall(1100, 700) });
    await userEvent.keyboard("w");
    const field = screen.container.querySelector("textarea")!;
    await expect.poll(() => field.value).toBe("w");
    expect(document.activeElement).toBe(field);
  });

  it("writes the ask in the primary text colour and the headline's size, never muted", async () => {
    await using screen = await render(
      <>
        <DecisionHarness />
        <span id="primary" className="text-foreground" />
        <span id="muted" className="text-muted-foreground" />
      </>,
      { container: tall(1100, 700) },
    );
    const colour = (element: Element | null) => getComputedStyle(element!).color;
    const ask = screen.container.querySelector("[data-zen-ask]");
    expect(colour(ask)).toBe(colour(screen.container.querySelector("#primary")));
    expect(colour(ask)).not.toBe(colour(screen.container.querySelector("#muted")));
    expect(getComputedStyle(ask!).fontSize).toBe("20px");
  });

  it("keeps every option in the bottom half of a 390 x 844 screen on a short card", async () => {
    await using screen = await render(<DecisionHarness phone />, { container: tall(390, 844) });
    const options = [...screen.container.querySelectorAll("[data-zen-option]")];
    expect(options).toHaveLength(2);
    for (const option of options)
      expect(option.getBoundingClientRect().top).toBeGreaterThanOrEqual(844 / 2);
    // The ask is at the top, above them.
    expect(
      screen.container.querySelector("[data-zen-ask]")!.getBoundingClientRect().top,
    ).toBeLessThan(844 / 4);
  });

  it("leaves the digest title out of a card with a question", async () => {
    const view = zenDigestView(
      {
        ...digest,
        parts: [{ ...digest.parts[0]!, headline: "2 decisions: an SSD offer and a dartboard" }],
      } as unknown as ThreadDigest,
      () => null,
    )!;
    await using screen = await render(
      <ZenDigestBody view={view} threadRef={threadRef} hideHeadline onOpenFull={() => {}} />,
    );
    expect(screen.container.textContent).not.toContain("2 decisions");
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

describe("an option row", () => {
  const row = (phone: boolean, over: Partial<Parameters<typeof ZenOption>[0]> = {}) => (
    <ZenOption
      index={0}
      label="Yes, widen the mandate"
      description="Sells used for 201 EUR median"
      recommended
      certainty={null}
      multiSelect={false}
      state="idle"
      disabled={false}
      phone={phone}
      onSelect={() => {}}
      {...over}
    />
  );

  it("shows the Enter keycap on the recommended one and a certainty only when it is known", async () => {
    await using unknown = await render(row(false), { container: tall(600, 300) });
    expect(unknown.container.querySelector("[data-zen-enter-key]")).not.toBeNull();
    // No dashed "?" ring for a certainty nobody gave.
    expect(unknown.container.querySelector("circle[stroke-dasharray]")).toBeNull();
    expect(unknown.container.textContent).not.toContain("?");
    await using known = await render(row(false, { certainty: 75 }), { container: tall(600, 300) });
    expect(known.container.textContent).toContain("75%");
  });

  it("dims the digit keycaps while a reply is being typed", async () => {
    await using screen = await render(row(false, { digitsDim: true }), {
      container: tall(600, 300),
    });
    const digit = screen.container.querySelector("kbd:not([data-zen-enter-key])")!;
    expect(Number(getComputedStyle(digit).opacity)).toBeLessThan(1);
  });

  it("says Recommended once on the phone and stays about 56 px high", async () => {
    await using screen = await render(row(true, { certainty: 75 }), { container: tall(390, 300) });
    const text = screen.container.textContent ?? "";
    expect(text.match(/Recommended/g)).toHaveLength(1);
    expect(text).toContain("75 % sure");
    const height = screen.container
      .querySelector("[data-zen-option]")!
      .getBoundingClientRect().height;
    expect(height).toBeLessThanOrEqual(64);
  });
});

describe("the target chip", () => {
  const chip = (newIn: boolean) => (
    <ZenTargetChip
      target={
        {
          ref: newIn ? null : ({ environmentId: "e", threadId: "t" } as never),
          newIn: newIn
            ? ({ environmentId: "e", projectId: "p", modelSelection: {} } as never)
            : null,
          title: newIn ? "New thread in PowerPrompt" : "Hexkeys",
          project: "PowerPrompt",
          state: null,
        } as never
      }
      timing="after"
      sent={false}
      onTiming={() => {}}
      onReopen={() => {}}
      onClear={() => {}}
    />
  );

  it("names the project for a new thread and has no timing switch there", async () => {
    await using fresh = await render(chip(true), { container: tall(600, 200) });
    expect(fresh.container.textContent).toContain("New thread in PowerPrompt");
    expect(fresh.container.textContent).not.toContain("After this turn");
    expect(fresh.container.textContent).not.toContain("Interrupt now");
    await using session = await render(chip(false), { container: tall(600, 200) });
    expect(session.container.textContent).toContain("After this turn");
  });
});

describe("the sent card", () => {
  const lines = [
    { question: "Keep it?", answer: "Yes", choices: ["Yes", "No"] },
    { question: "Which set?", answer: "De Decker", choices: ["CUESOUL", "De Decker"] },
  ];

  it("says Sent once", async () => {
    await using plain = await render(
      <ZenSentLines lines={lines} when="11:58" correcting={false} picked={null} onPick={() => {}} />,
      { container: tall(500, 400) },
    );
    expect(plain.container.textContent?.match(/Sent/g)).toHaveLength(1);
  });

  it("offers the options again while he corrects, the sent ones marked and every one pickable", async () => {
    await using fixing = await render(
      <ZenSentLines lines={lines} when="11:58" correcting picked={null} onPick={() => {}} />,
      { container: tall(500, 400) },
    );
    const options = [...fixing.container.querySelectorAll("[data-zen-option]")];
    expect(options).toHaveLength(4);
    const pressed = options.filter((option) => option.getAttribute("aria-pressed") === "true");
    expect(pressed.map((option) => option.textContent)).toEqual([
      expect.stringContaining("Yes"),
      expect.stringContaining("De Decker"),
    ]);
    expect(options.every((option) => !(option as HTMLButtonElement).disabled)).toBe(true);
  });

  it("keeps the dock the same height entering a correction", async () => {
    const dock = (correcting: boolean) => (
      <ZenSentDock
        correcting={correcting}
        text=""
        sending={false}
        onChange={() => {}}
        onCorrect={() => {}}
        onCancel={() => {}}
        onSubmit={() => {}}
        onNext={() => {}}
      />
    );
    await using rest = await render(dock(false), { container: tall(500, 200) });
    await using fixing = await render(dock(true), { container: tall(500, 200) });
    const height = (root: HTMLElement) =>
      root.querySelector("[data-zen-dock]")!.getBoundingClientRect().height;
    expect(height(fixing.container)).toBe(height(rest.container));
  });

  it("lines the header's time up with the right edge of the rows", async () => {
    const container = tall(500, 100);
    await using screen = await render(
      <ZenCardHeader
        project={null}
        since={Date.parse("2026-12-10T20:21:00Z")}
        onOpenProject={() => {}}
        onOpenThread={() => {}}
        more={null}
      />,
      { container },
    );
    const time = screen.container.querySelector("time")!.getBoundingClientRect();
    expect(Math.abs(time.right - container.getBoundingClientRect().right)).toBeLessThanOrEqual(1);
  });
});

describe("the card against its mock", () => {
  it("puts Done above the reply field on both layouts", async () => {
    for (const phone of [false, true]) {
      await using screen = await render(
        <ZenDock
          phone={phone}
          value=""
          onChange={() => {}}
          onSubmit={() => {}}
          placeholder="Reply"
          label="Reply"
          submitLabel="Send"
          actions={<ZenDoneButton phone={phone} pending={null} onDone={() => {}} />}
        />,
        { container: tall(phone ? 390 : 800, 300) },
      );
      const done = screen.container.querySelector("[data-zen-primary]")!.getBoundingClientRect();
      const field = screen.container.querySelector("textarea")!.getBoundingClientRect();
      expect(done.bottom).toBeLessThanOrEqual(field.top);
    }
  });

  it("draws the project's monogram at the mock's size", async () => {
    await using screen = await render(
      <ZenCardHeader
        project={
          {
            environmentId: "e",
            workspaceRoot: "/w",
            title: "PowerPrompt",
            faviconPath: null,
            projectIcon: { kind: "monogram", text: "PP", color: "blue" },
          } as never
        }
        since={Date.parse("2026-12-10T20:21:00Z")}
        onOpenProject={() => {}}
        onOpenThread={() => {}}
        more={null}
      />,
      { container: tall(500, 100) },
    );
    const monogram = screen.container
      .querySelector("[data-slot=project-monogram]")!
      .getBoundingClientRect();
    expect(monogram.width).toBeGreaterThanOrEqual(20);
  });

  it("shows no copy control under a digest table", async () => {
    const view = zenDigestView(digest, () => null)!;
    await using screen = await render(
      <ZenDigestBody view={view} threadRef={threadRef} onOpenFull={() => {}} />,
      { container: tall(700, 600) },
    );
    await expect.poll(() => screen.container.querySelector("th")).not.toBeNull();
    // The copy control may stay in the DOM, but nothing of it is drawn.
    const copies = [...screen.container.querySelectorAll(".chat-markdown-table-container button")];
    expect(copies.every((button) => button.getBoundingClientRect().width === 0)).toBe(true);
  });

  it("mutes the table's headers", async () => {
    const view = zenDigestView(digest, () => null)!;
    await using screen = await render(
      <>
        <ZenDigestBody view={view} threadRef={threadRef} onOpenFull={() => {}} />
        <span id="muted" className="text-muted-foreground" />
      </>,
      { container: tall(700, 600) },
    );
    await expect.poll(() => screen.container.querySelector("th")).not.toBeNull();
    const header = getComputedStyle(screen.container.querySelector("th")!).color;
    expect(header).toBe(getComputedStyle(screen.container.querySelector("#muted")!).color);
  });

  it("shows no progress line when there is nothing to say", async () => {
    await using screen = await render(<ZenProgress note={null} at={null} />, {
      container: tall(400, 100),
    });
    expect(screen.container.textContent).toBe("");
  });
});

describe("a picked session's live view", () => {
  it("shows its headline, what it does now with the ETA unknown, and his open requests there", async () => {
    await using screen = await render(
      <ZenSessionPeek
        headline="Shell built"
        state="Building the web client shell"
        requests={["Wire the board to the queue"]}
      />,
      { container: tall(500, 300) },
    );
    const text = screen.container.textContent ?? "";
    expect(text).toContain("Shell built");
    expect(text).toContain("Building the web client shell");
    expect(text).toContain("ETA unknown");
    expect(text).toContain("Wire the board to the queue");
  });

  it("says unknown for a session it knows nothing of", async () => {
    await using screen = await render(
      <ZenSessionPeek headline={null} state={null} requests={[]} />,
      { container: tall(500, 300) },
    );
    expect(screen.container.textContent).toContain("Unknown");
  });
});

describe("what reaches an option row and a picker row", () => {
  it("dims the digit keycaps of a question's options while a reply is typed", async () => {
    const shared = {
      questions: QUESTIONS,
      drafts: {},
      sending: false,
      disabled: false,
      active: 0,
      onToggle: () => {},
      onCustomAnswer: () => {},
      onSend: () => {},
    };
    await using screen = await render(<ZenQuestions part="options" digitsDim {...shared} />, {
      container: tall(600, 400),
    });
    const digits = [...screen.container.querySelectorAll("kbd")];
    expect(digits.length).toBeGreaterThan(0);
    expect(digits.every((digit) => Number(getComputedStyle(digit).opacity) < 1)).toBe(true);
  });

  it("names each session in the picker by what it does", async () => {
    const target = {
      ref: { environmentId: "e", threadId: "t" },
      newIn: null,
      title: "Hexkeys",
      project: "Hexkeys",
      state: "completed",
      summary: "Slide log fixed",
    } as never;
    await using screen = await render(
      <ZenTargetPicker matches={[target]} highlighted={0} onPick={() => {}} />,
      { container: tall(600, 200) },
    );
    expect(screen.container.textContent).toContain("Slide log fixed");
  });
});
