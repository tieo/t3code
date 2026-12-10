import type { ThreadDigest, ZenDigestPart } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { zenDigestQuestions, zenDigestReply, zenDigestView, zenFirstLine } from "./zenDigest.logic";

const part = (over: Partial<ZenDigestPart>): ZenDigestPart => ({
  kind: "answer",
  answers: null,
  topic: "Cost",
  headline: "Sonnet for scene redesigns",
  blocks: [],
  focus: null,
  facts: [],
  state: "done",
  user_action: null,
  ...over,
});

const digest = (parts: ZenDigestPart[], status: ThreadDigest["status"] = "ready"): ThreadDigest =>
  ({
    status,
    parts,
    asks: [{ id: "U2", messageId: "m-ask" }],
    blocks: [{ id: "B6", messageId: "m-a", text: "| model | cost |\n|---|---|" }],
  }) as unknown as ThreadDigest;

describe("zenDigestView", () => {
  it("leads with the first answer, quotes his message and shows the focus block as is", () => {
    const view = zenDigestView(
      digest([
        part({ kind: "state", headline: "Building" }),
        part({ answers: "U2", focus: "B6" }),
        part({ headline: "Patches have no estimate yet" }),
      ]),
      (id) => (id === "m-ask" ? "by model etc." : null),
    );
    expect(view?.lead.headline).toBe("Sonnet for scene redesigns");
    expect(view?.asked).toEqual({ messageId: "m-ask", text: "by model etc." });
    expect(view?.focus).toContain("| model | cost |");
    expect(view?.more.map((entry) => entry.headline)).toEqual(["Patches have no estimate yet"]);
    expect(view?.state?.headline).toBe("Building");
  });

  it("carries the card's context line for a card without a question", () => {
    const view = zenDigestView(
      { ...digest([part({})]), context: 'For your request "cheap 2 TB NVMe"' } as ThreadDigest,
      () => null,
    );
    expect(view?.context).toBe('For your request "cheap 2 TB NVMe"');
    expect(zenDigestView(digest([part({})]), () => null)?.context).toBeNull();
    for (const empty of ["", "   "]) {
      const blank = { ...digest([part({})]), context: empty } as ThreadDigest;
      expect(zenDigestView(blank, () => null)?.context).toBeNull();
    }
  });

  it("has no view for a digest that is pending, failed, or only state", () => {
    expect(zenDigestView(digest([part({})], "pending"), () => null)).toBeNull();
    expect(zenDigestView(digest([part({})], "failed"), () => null)).toBeNull();
    expect(zenDigestView(digest([part({ kind: "state" })]), () => null)).toBeNull();
    expect(zenDigestView(null, () => null)).toBeNull();
  });

  it("quotes nothing when his message is not in the thread", () => {
    expect(zenDigestView(digest([part({ answers: "U2" })]), () => null)?.asked).toBeNull();
  });
});

describe("zenFirstLine", () => {
  it("takes the first non-empty line", () => {
    expect(zenFirstLine("\n\n  Done.  \nMore")).toBe("Done.");
  });
});

describe("zenDigestQuestions", () => {
  const ask = (over: Partial<ZenDigestPart>) =>
    part({
      kind: "question",
      ask: "Buy the PCIe 3.0 SSD at 185 EUR?",
      short: "SSD offer",
      options: [
        { label: "Yes, widen the mandate", detail: "Sells for 201 EUR", recommended: true },
        { label: "No, drop it", detail: null, recommended: false },
      ],
      ...over,
    });

  it("takes the question parts that carry an ask and choices, with their short", () => {
    const questions = zenDigestQuestions(
      digest([
        part({}),
        ask({}),
        ask({ ask: "Which dartboard set?", short: null, topic: "Dartboard order today" }),
      ]),
    );
    expect(questions.map((entry) => entry.short)).toEqual(["SSD offer", "Dartboard order"]);
    expect(questions[0]?.choices[0]).toEqual({
      label: "Yes, widen the mandate",
      detail: "Sells for 201 EUR",
      recommended: true,
    });
  });

  it("gives each question its own for, never another question's", () => {
    const questions = zenDigestQuestions(
      digest([
        ask({ for: "To finish the dartboard order from Dec 6" }),
        ask({ ask: "Which set?", for: "To pick the NAS cache drive you asked for" }),
        ask({ ask: "Third?", for: null }),
      ]),
    );
    expect(questions.map((entry) => entry.purpose)).toEqual([
      "To finish the dartboard order from Dec 6",
      "To pick the NAS cache drive you asked for",
      null,
    ]);
  });

  it("gives none for a digest from before v3 or one that is not ready", () => {
    expect(zenDigestQuestions(digest([ask({ options: null })]))).toEqual([]);
    expect(zenDigestQuestions(digest([ask({})], "pending"))).toEqual([]);
    expect(zenDigestQuestions(null)).toEqual([]);
  });

  it("sends the label alone for one question and ask with label for several", () => {
    const one = zenDigestQuestions(digest([ask({})]));
    expect(zenDigestReply(one, { [one[0]!.id]: "No, drop it" })).toBe("No, drop it");
    const two = zenDigestQuestions(digest([ask({}), ask({ ask: "Which set?" })]));
    expect(zenDigestReply(two, { "digest-0": "Yes", "digest-1": "De Decker" })).toBe(
      "Buy the PCIe 3.0 SSD at 185 EUR? Yes\nWhich set? De Decker",
    );
  });
});
