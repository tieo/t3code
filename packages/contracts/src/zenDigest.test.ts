import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { ZenDigestOutput, ZenDigestPart } from "./zenDigest.ts";

const decodePart = Schema.decodeUnknownSync(ZenDigestPart);
const decodeOutput = Schema.decodeUnknownSync(ZenDigestOutput);

const part = {
  kind: "result",
  answers: null,
  topic: "Order",
  headline: "Ordered",
  blocks: [],
  focus: null,
  facts: [{ label: "Median", value: "201 EUR", url: "https://example.com/sold" }],
  state: "done",
  user_action: null,
  links: [{ label: "Order", url: "https://example.com/order/1" }],
};

describe("digest links", () => {
  it("keeps a url on a fact, an option and a part's links in the stored shape", () => {
    const stored = decodePart({
      ...part,
      kind: "question",
      options: [{ label: "Buy", detail: null, recommended: true, url: "https://example.com/l/1" }],
    });
    expect(stored.facts[0]?.url).toBe("https://example.com/sold");
    expect(stored.options?.[0]?.url).toBe("https://example.com/l/1");
    expect(stored.links?.[0]).toEqual({ label: "Order", url: "https://example.com/order/1" });
  });

  it("accepts a model answer with null urls and more links than a card shows", () => {
    const output = decodeOutput({
      parts: [
        {
          ...part,
          facts: [{ label: "Median", value: "201 EUR", url: null }],
          links: Array.from({ length: 6 }, (_, index) => ({
            label: `l${index}`,
            url: "https://e.x",
          })),
        },
      ],
    });
    expect(output.parts[0]?.links).toHaveLength(6);
  });

  it("bounds a stored part to three links", () => {
    expect(() =>
      decodePart({
        ...part,
        links: Array.from({ length: 4 }, () => ({ label: "x", url: "https://e.x" })),
      }),
    ).toThrow();
  });
});
