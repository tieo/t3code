import { assert, it } from "@effect/vitest";

import {
  parseAttentionMarker,
  stripAttentionMarker,
  validateAttentionDeclaration,
} from "./attentionMarker.ts";

it("parses a result marker and strips its line from the reply", () => {
  const parsed = parseAttentionMarker(
    'Work is ready.\n::t3-attention{"vote":"result","summary":"The report is ready to inspect."}',
  );
  assert.deepStrictEqual(parsed, {
    declaration: { vote: "result", summary: "The report is ready to inspect." },
    text: "Work is ready.",
  });
});

it("parses vote and parkOnJobId without a summary", () => {
  const parsed = parseAttentionMarker(
    'Waiting on the build.\n::t3-attention{"vote":"nothing","parkOnJobId":"t3job-0123456789ab"}\n',
  );
  assert.deepStrictEqual(parsed?.declaration, {
    vote: "nothing",
    parkOnJobId: "t3job-0123456789ab",
  });
  assert.strictEqual(parsed?.text, "Waiting on the build.");
});

it("leaves a reply whose last line is no marker unchanged", () => {
  assert.strictEqual(parseAttentionMarker("Done.\nAll good."), null);
  assert.strictEqual(stripAttentionMarker("Done."), "Done.");
});

it("does not treat a marker above the last line as a declaration", () => {
  const text = '::t3-attention{"vote":"nothing"}\nOne more sentence after it.';
  assert.strictEqual(parseAttentionMarker(text), null);
  assert.strictEqual(stripAttentionMarker(text), text);
});

it("strips a marker-shaped line with invalid JSON and declares nothing", () => {
  const parsed = parseAttentionMarker("Done.\n::t3-attention{not json}");
  assert.deepStrictEqual(parsed, { declaration: null, text: "Done." });
});

it("strips a marker with an unknown vote and declares nothing", () => {
  const parsed = parseAttentionMarker('Done.\n::t3-attention{"vote":"later"}');
  assert.deepStrictEqual(parsed, { declaration: null, text: "Done." });
});

it("reduces a marker-only reply to empty text", () => {
  assert.deepStrictEqual(parseAttentionMarker('::t3-attention{"vote":"nothing"}'), {
    declaration: { vote: "nothing" },
    text: "",
  });
});

it("validateAttentionDeclaration requires standalone summaries for input and result votes", () => {
  assert.deepStrictEqual(
    validateAttentionDeclaration({ vote: "nothing", hasPendingUserInputCard: false }),
    { ok: true },
  );
  assert.deepStrictEqual(
    validateAttentionDeclaration({
      vote: "nothing",
      summary: "ignored",
      hasPendingUserInputCard: false,
    }),
    { ok: true },
  );
  assert.strictEqual(
    validateAttentionDeclaration({ vote: "input", hasPendingUserInputCard: false }).ok,
    false,
  );
  assert.strictEqual(
    validateAttentionDeclaration({ vote: "input", summary: "   ", hasPendingUserInputCard: false })
      .ok,
    false,
  );
  assert.deepStrictEqual(
    validateAttentionDeclaration({ vote: "input", hasPendingUserInputCard: true }),
    { ok: true },
  );
  assert.deepStrictEqual(
    validateAttentionDeclaration({
      vote: "input",
      summary: "  Choose A, B, or C\nfor redacting old keys.  ",
      hasPendingUserInputCard: false,
    }),
    { ok: true, summary: "Choose A, B, or C for redacting old keys." },
  );
  assert.strictEqual(
    validateAttentionDeclaration({ vote: "result", hasPendingUserInputCard: false }).ok,
    false,
  );
  assert.deepStrictEqual(
    validateAttentionDeclaration({
      vote: "result",
      summary: "The laptop is now on generation 382 and verified.",
      hasPendingUserInputCard: false,
    }),
    { ok: true, summary: "The laptop is now on generation 382 and verified." },
  );
  assert.strictEqual(
    validateAttentionDeclaration({
      vote: "result",
      summary: "x".repeat(401),
      hasPendingUserInputCard: false,
    }).ok,
    false,
  );
});
