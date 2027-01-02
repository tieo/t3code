import { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Command } from "@t3tools/contracts/orchestrationV2";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  declareAttentionMarker,
  parseAttentionMarker,
  stripAttentionMarker,
  stripAttentionMarkerEvent,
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

const reply = (text: string, streaming: boolean) =>
  ({ type: "message.updated", message: { role: "assistant", text, streaming } }) as never;
const textOf = (event: unknown) => (event as { message: { text: string } }).message.text;

it("never shows a marker that is still streaming", () => {
  const marker = '::t3-attention{"vote":"nothing"}';
  for (let length = 1; length <= marker.length; length++) {
    const held = stripAttentionMarkerEvent(reply(`Done.\n${marker.slice(0, length)}`, true));
    assert.strictEqual(textOf(held.event), "Done.");
    assert.strictEqual(held.marker, undefined);
  }
  const finished = stripAttentionMarkerEvent(reply(`Done.\n${marker}`, false));
  assert.strictEqual(textOf(finished.event), "Done.");
  assert.deepStrictEqual(finished.marker, { vote: "nothing" });
});

it.effect("declares a marker as the tool does, and nothing the tool would refuse", () =>
  Effect.gen(function* () {
    const sent: Array<unknown> = [];
    const dispatch = (command: OrchestrationV2Command) =>
      Effect.sync(() => {
        if (command.type === "thread.metadata.update") sent.push(command.attentionDeclaration);
      });
    const ids = { threadId: ThreadId.make("thread:1"), runId: RunId.make("run:1") };
    yield* declareAttentionMarker(dispatch, {
      ...ids,
      marker: { vote: "nothing", summary: "ignored", parkOnJobId: "t3job-0123456789ab" },
    });
    yield* declareAttentionMarker(dispatch, { ...ids, marker: { vote: "result" } });
    assert.deepStrictEqual(sent, [
      { runId: "run:1", vote: "nothing", parkOnJobId: "t3job-0123456789ab" },
    ]);
  }),
);
