import type { ZenDigestPart } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { zenDedupeUrls } from "./zenDigestLinks";
import { zenDigestQuestions, zenDigestView } from "./zenDigest.logic";

const SAMSUNG = "https://www.ebay.example/itm/samsung-970";
const BOARD = "https://shop.example/board";

const part = (over: Partial<ZenDigestPart>): ZenDigestPart =>
  ({
    kind: "answer",
    answers: null,
    topic: "topic",
    headline: "headline",
    blocks: [],
    focus: null,
    facts: [],
    state: "done",
    user_action: null,
    ...over,
  }) as ZenDigestPart;

// The real c08 digest sent the Samsung page three times: on an option and on two facts.
const ssd = part({
  kind: "question",
  ask: "Allow PCIe 3.0?",
  facts: [
    { label: "Samsung price", value: "185 EUR", url: SAMSUNG },
    { label: "Samsung wear", value: "40 % used", url: SAMSUNG },
    { label: "Board", value: "Blade 6", url: BOARD },
  ],
  options: [
    { label: "Allow PCIe 3.0", detail: null, recommended: false, url: SAMSUNG },
    { label: "Keep the rule", detail: null, recommended: true },
  ],
});

describe("zenDedupeUrls", () => {
  it("keeps a url on the option and drops it from the facts and links that repeat it", () => {
    const [deduped] = zenDedupeUrls([
      {
        ...ssd,
        links: [
          { label: "Samsung", url: SAMSUNG },
          { label: "Board", url: BOARD },
        ],
      },
    ]);
    expect(deduped?.options?.[0]?.url).toBe(SAMSUNG);
    expect(deduped?.facts.map((fact) => fact.url)).toEqual([undefined, undefined, BOARD]);
    expect(deduped?.links).toEqual([]);
  });

  it("keeps each url once across the parts of a card", () => {
    const parts = zenDedupeUrls([
      ssd,
      part({ facts: [{ label: "Samsung again", value: "x", url: SAMSUNG }] }),
    ]);
    const urls = parts.flatMap((entry) => [
      ...entry.facts.map((fact) => fact.url),
      ...(entry.options ?? []).map((option) => option.url),
      ...(entry.links ?? []).map((link) => link.url),
    ]);
    expect(urls.filter((url) => url === SAMSUNG)).toHaveLength(1);
  });

  it("reaches the question and the answer a card shows", () => {
    const digest = { status: "ready", title: "t", asks: [], blocks: [], parts: [ssd] } as never;
    const question = zenDigestQuestions(digest)[0]!;
    expect(question.choices[0]?.url).toBe(SAMSUNG);
    expect(question.facts.filter((fact) => fact.url === SAMSUNG)).toHaveLength(0);
    const answer = {
      status: "ready",
      asks: [],
      blocks: [],
      parts: [part({ facts: ssd.facts, links: [{ label: "Samsung", url: SAMSUNG }] })],
    } as never;
    const view = zenDigestView(answer, () => null)!;
    const all = [
      ...view.lead.facts.map((fact) => fact.url),
      ...(view.lead.links ?? []).map((link) => link.url),
    ];
    expect(all.filter((url) => url === SAMSUNG)).toHaveLength(1);
  });
});
