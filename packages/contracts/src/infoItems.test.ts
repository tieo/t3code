import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { applyInfoItemsEvent, TellUserInput, tellUserRefusal } from "./infoItems.ts";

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
      "ended needs the key it ends.",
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
  it("leaves sign-ins to request_secret: an agent cannot send a secret item", () => {
    const sent: ReadonlyArray<unknown> = [
      { kind: "secret", text: "Sign in." },
      { kind: "status", text: "Running" },
    ];
    expect(sent.map((input) => decodeTellUserInput(input)._tag)).toEqual(["None", "Some"]);
  });
});

describe("applyInfoItemsEvent", () => {
  const digest = (threadId: string) =>
    ({ threadId, runId: `run-${threadId}`, status: "ready" }) as never;
  it("drops the digest of a thread the server says is gone, and keeps the others", () => {
    const held = applyInfoItemsEvent(undefined, {
      kind: "snapshot",
      items: [],
      turnEnds: [],
      digests: [digest("a"), digest("b")],
    });
    const next = applyInfoItemsEvent(held, {
      kind: "delta",
      upserted: [],
      removed: [],
      removedDigests: ["a" as never],
    });
    expect(next.digests?.map((entry) => entry.threadId)).toEqual(["b"]);
  });
});
