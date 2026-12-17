import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { TellUserInput, tellUserRefusal } from "./infoItems.ts";

const now = "2026-12-09T12:00:00.000Z";

describe("tellUserRefusal", () => {
  it.each<[string, TellUserInput, string | null]>([
    ["a plain result", { kind: "result", text: "Shipped." }, null],
    [
      "a decision with options",
      { kind: "decide", text: "Ship now?", options: ["Now", "Later"] },
      null,
    ],
    [
      "an action with its page",
      { kind: "act", text: "Sign in once.", url: "https://example.com/sign-in" },
      null,
    ],
    [
      "a keyed state with a guessed end",
      { kind: "result", key: "deploy:host-a", text: "Building", eta: "2026-12-09T19:00:00Z" },
      null,
    ],
    [
      "a status with a guessed end",
      { kind: "status", text: "Release build running", eta: "2026-12-09T19:00:00Z" },
      null,
    ],
    ["a status that is over", { kind: "status", text: "Deployed.", ended: true }, null],
    [
      "a decision withdrawn by key needs no options",
      { kind: "decide", key: "decide:editor", text: "Built.", ended: true },
      null,
    ],
    [
      "a card withdrawn by its id",
      { kind: "result", text: "Built.", ended: true, itemId: "info:abc" as never },
      null,
    ],
    [
      "a withdrawal naming both key and id",
      { kind: "result", text: "x", ended: true, key: "k", itemId: "info:abc" as never },
      "ended takes the key or the itemId, not both.",
    ],
    [
      "an itemId without ended",
      { kind: "result", text: "x", itemId: "info:abc" as never },
      "itemId withdraws a card: pass ended:true with it.",
    ],
    [
      "a decision without options",
      { kind: "decide", text: "Ship now?" },
      'decide needs options: ["first = recommended", …], 2 to 6.',
    ],
    [
      "a decision with one option",
      { kind: "decide", text: "Ship now?", options: ["Now"] },
      'decide needs options: ["first = recommended", …], 2 to 6.',
    ],
    [
      "the same option twice",
      { kind: "decide", text: "Ship now?", options: ["Now", "Now "] },
      "two options are the same.",
    ],
    [
      "options on a result",
      { kind: "result", text: "Done.", options: ["a", "b"] },
      "only decide takes options.",
    ],
    [
      "an action the user does on their phone",
      { kind: "act", text: "Confirm the code.", url: "https://example.com/p/1", step: "phone" },
      null,
    ],
    [
      "a phone step on a status",
      { kind: "status", text: "Waiting for the phone.", step: "phone" },
      "only act takes step.",
    ],
    [
      "an action without its page",
      { kind: "act", text: "Sign in." },
      "act needs url: the page where the user does it.",
    ],
    [
      "a relative url",
      { kind: "act", text: "Sign in.", url: "/login" },
      "url is not an absolute URL.",
    ],
    [
      "a phone link",
      { kind: "act", text: "Call.", url: "tel:+491234" },
      "url must start with http:// or https://.",
    ],
    [
      "an Android intent",
      { kind: "act", text: "Open.", url: "intent://scan/#Intent;scheme=zxing;end" },
      "url must start with http:// or https://.",
    ],
    [
      "a local host name",
      { kind: "act", text: "Open the router.", url: "http://router.local/" },
      null,
    ],
    [
      "an over-long result",
      { kind: "result", text: "x".repeat(501) },
      "text is 501 characters; keep it to 500, the part the user needs, and link the rest with `url`.",
    ],
    [
      "a key with spaces",
      { kind: "result", key: "my deploy", text: "Building" },
      "key is letters, digits and : . _ / @ -, up to 80, like `deploy:staging`.",
    ],
    [
      "ended without a key",
      { kind: "result", text: "Over.", ended: true },
      "ended needs the key or itemId of the card it withdraws.",
    ],
    [
      "an eta kind without an eta",
      { kind: "result", key: "k", text: "a", etaKind: "known" },
      "etaKind needs eta.",
    ],
    [
      "an eta in the past",
      { kind: "result", key: "k", text: "a", eta: "2026-12-09T11:00:00Z" },
      "eta is in the past.",
    ],
    [
      "an eta that is no time",
      { kind: "result", key: "k", text: "a", eta: "tonight" },
      "eta is not an ISO time like 2026-12-09T19:00:00Z.",
    ],
  ])("%s", (_name, input, expected) => {
    expect(tellUserRefusal(input, now)).toBe(expected);
  });
});

const decodeTellUserInput = Schema.decodeUnknownOption(TellUserInput);

describe("TellUserInput", () => {
  it("preserves an imperative question and explicit preview identity without duplicating options", () => {
    const decision = {
      question: "Choose the resource tree layout.",
      rationale: "Compare overlapping counters and missing coverage.",
      choices: [
        { id: "tree", value: "Tree (Recommended, 85%)", visualAttachmentId: "tree-preview" },
        { id: "table", value: "Table", visualAttachmentId: "table-preview" },
      ],
    };
    const input = {
      kind: "decide",
      text: decision.question,
      decision,
    };
    const parsed = decodeTellUserInput(input);
    expect(parsed).toMatchObject({ _tag: "Some", value: input });
    if (parsed._tag === "Some") expect(tellUserRefusal(parsed.value, now)).toBeNull();
  });

  it("leaves sign-ins to request_secret: an agent cannot send a secret item", () => {
    const sent: ReadonlyArray<unknown> = [
      { kind: "secret", text: "Sign in." },
      { kind: "status", text: "Running" },
    ];
    expect(sent.map((input) => decodeTellUserInput(input)._tag)).toEqual(["None", "Some"]);
  });
});
