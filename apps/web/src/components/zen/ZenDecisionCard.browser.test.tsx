import type { ZenItem } from "@t3tools/client-runtime/state/zen-queue";
import type { ThreadDigest } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import "../../index.css";

import { ZenCorner } from "./ZenCorner";
import { ZenDigestContent, ZenDigestDecisionItem } from "./ZenDigestContent";
import { zenDigestQuestions, zenDigestView } from "./zenDigest.logic";
import { zenDoneOffered } from "./zenDigestDecision";
import { useZenStore } from "./zenStore";

const question = (short: string, ask: string, purpose: string, labels: string[]) => ({
  kind: "question",
  answers: null,
  topic: `${short} topic`,
  headline: `Headline of ${short}`,
  blocks: [],
  focus: null,
  facts: [{ label: `${short} fact`, value: "a value" }],
  state: "waiting_on_user",
  user_action: null,
  for: purpose,
  ask,
  short,
  options: labels.map((label, index) => ({
    label,
    detail: `${label} detail`,
    recommended: index === 0,
  })),
});
const other = (kind: string, headline: string) => ({
  kind,
  answers: null,
  topic: headline,
  headline,
  blocks: [],
  focus: null,
  facts: [],
  state: "done",
  user_action: null,
});
const digestOf = (title: string, parts: unknown[]) =>
  ({ status: "ready", title, asks: [], blocks: [], parts }) as unknown as ThreadDigest;

// The shapes of corpus cards c08 (2 questions, then answers) and c50 (3 questions, then a failure).
const c08 = digestOf("2 decisions: the board order and the rule", [
  question(
    "Board",
    "Which order should be placed, the first set or the second?",
    "Your request for the same set as before.",
    ["First set", "Second set"],
  ),
  question("Rule", "Should the rule allow the older drive?", "Your rules for the drive.", [
    "Keep the rule",
    "Allow it",
  ]),
  other("answer", "Dropped the third set: it bounces out most"),
  other("answer", "Buy the new board instead of the old one"),
]);
const c50 = digestOf("3 decisions: the hatch, the guide and the bottle", [
  question(
    "Hatch",
    "Keep the hatch at the back, or drop the lid over the bins?",
    "Choosing how the machine gets out.",
    ["Hatch at back", "Lid off"],
  ),
  question(
    "Lid guide",
    "How far from the front edge does the lid guide end?",
    "Choosing the back hatch.",
    ["300 mm or less", "More than 300 mm", "Not sure yet"],
  ),
  question(
    "Bottle",
    "Shall the 6 kg bottle be ordered for 164.99 EUR?",
    "Choosing a bottle that fits.",
    ["The 6 kg bottle", "The other bottle"],
  ),
  other("failure", "The front hatch cuts the guide for the bin lid"),
]);
const five = digestOf(
  "5 decisions",
  ["One", "Two", "Three", "Four", "Five"].map((name) =>
    question(name, `Ask number ${name}?`, `Purpose of ${name}.`, ["Yes", "No"]),
  ),
);

const item = (key: string) => ({ key }) as unknown as ZenItem;
const threadRef = { environmentId: "e", threadId: "t" } as never;
const content = (digest: ThreadDigest, key: string) => {
  const questions = zenDigestQuestions(digest);
  return (
    <>
      <ZenDigestContent
        view={zenDigestView(digest, () => null)!}
        questions={questions}
        item={item(key)}
        online
        phone={false}
        threadRef={threadRef}
        onOpenFull={() => {}}
      />
      <ZenDigestDecisionItem
        part="options"
        item={item(key)}
        questions={questions}
        online
        phone={false}
        threadRef={threadRef}
      />
    </>
  );
};
const setPicks = (key: string, picks: Record<string, string>, active: number) =>
  useZenStore.setState((state) => ({
    digestPicks: { ...state.digestPicks, [key]: { picks, active } },
  }));

describe("a card with several questions", () => {
  it("shows only the question he is on: no other ask or part of the digest on the card", async () => {
    await using screen = await render(content(five, "five-1"));
    const root = screen.container;
    expect(root.querySelectorAll("[data-zen-ask]")).toHaveLength(1);
    expect(root.querySelector("[data-zen-ask]")?.textContent).toBe("Ask number One?");
    for (const name of ["Two", "Three", "Four", "Five"]) {
      expect(root.textContent).not.toContain(`Ask number ${name}?`);
      expect(root.textContent).not.toContain(`Headline of ${name}`);
    }
    expect(root.querySelector("[data-zen-for]")?.textContent).toBe("Purpose of One.");
    expect(root.textContent).toContain("One fact");
  });

  it("does not print the other parts of a three-question digest above the question", async () => {
    await using screen = await render(content(c50, "c50-1"));
    expect(screen.container.textContent).not.toContain("The front hatch cuts the guide");
    expect(screen.container.textContent).not.toContain("How far from the front edge");
  });

  it("prints the second ask once when he is on it", async () => {
    setPicks("c08-1", { "digest-0": "First set" }, 1);
    await using screen = await render(content(c08, "c08-1"));
    const text = screen.container.textContent ?? "";
    expect(text.split("Should the rule allow the older drive?")).toHaveLength(2);
    expect(text).not.toContain("Which order should be placed");
    // The other parts of the digest are not on the card: not the first question's headline, nor this one's.
    expect(text).not.toContain("Headline of Rule");
    expect(text).not.toContain("Headline of Board");
  });

  it('asks "Send your 2 answers?" with each ask and its answer once every question is answered', async () => {
    setPicks("c08-2", { "digest-0": "First set", "digest-1": "Keep the rule" }, 1);
    await using screen = await render(content(c08, "c08-2"));
    const text = screen.container.textContent ?? "";
    expect(text).toContain("Send your 2 answers?");
    expect(text).toContain("Which order should be placed");
    expect(text).toContain("First set");
    expect(text).toContain("Should the rule allow the older drive?");
    expect(text).toContain("Keep the rule");
    expect(screen.container.querySelector("[data-zen-ask]")).toBeNull();
    await expect.element(screen.getByRole("button", { name: /Send 2 answers/ })).toBeVisible();
  });
});

describe("the bar and dock of a decision card", () => {
  it("names the next question in the desktop bar while another follows", async () => {
    await using screen = await render(
      <ZenCorner
        left={4}
        canGoBack={false}
        onBoard={() => {}}
        onBack={() => {}}
        connection="online"
        onOpenConnections={() => {}}
        phone={false}
        next="Lid guide"
      />,
    );
    expect(screen.container.querySelector("[data-zen-next]")?.textContent).toBe("Next: Lid guide");
  });

  it("offers no Done on a card that asks questions", () => {
    expect(zenDoneOffered(true, 2)).toBe(false);
    expect(zenDoneOffered(true, 0)).toBe(true);
    expect(zenDoneOffered(false, 0)).toBe(false);
  });
});

describe("the answer to a follow-up", () => {
  it("shows the earlier card above the answer", async () => {
    const answer = {
      ...digestOf("Because it is a used drive", [
        { ...other("answer", "Used drives sell for less"), kind: "answer" },
      ]),
      followUpOf: {
        runId: "run-card",
        title: "SSD offer and the dartboard order",
        headlines: ["Median sold 201 EUR", "Offer 185 EUR, about 40 % worn"],
      },
    } as unknown as ThreadDigest;
    await using screen = await render(
      <ZenDigestContent
        view={zenDigestView(answer, () => null)!}
        questions={[]}
        item={item("follow-1")}
        online
        phone={false}
        threadRef={threadRef}
        onOpenFull={() => {}}
      />,
    );
    const text = screen.container.textContent ?? "";
    const earlier = text.indexOf("SSD offer and the dartboard order");
    expect(earlier).toBeGreaterThanOrEqual(0);
    expect(text).toContain("Median sold 201 EUR");
    expect(text.indexOf("Because it is a used drive")).toBeGreaterThan(earlier);
  });
});
