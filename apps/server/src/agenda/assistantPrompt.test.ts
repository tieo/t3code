import { assert, describe, it } from "@effect/vitest";
import type { AgendaAssistantInput } from "@t3tools/contracts";

import {
  locate,
  parseAnswer,
  planThreadPasses,
  renderInput,
  renderSystem,
  type ResolveContext,
  resolveAnswer,
} from "./assistantPrompt.ts";

// The layout must equal Codeguard's renderer (codeguard agenda-assistant/eval/prompt.mjs), which
// the pack's examples are rendered with; this is its output for the same input.
describe("Agenda assistant prompt", () => {
  const input: AgendaAssistantInput = {
    pass: "ask",
    items: [
      {
        id: "i1",
        quote: "fix the sidebar",
        lines: ["fix the sidebar", "and its   scroll on mobile"],
        asks: 2,
        state: "open",
        here: true,
        likely: false,
      },
      {
        id: "i2",
        quote: "deploy staging when the queue is free",
        lines: ["deploy staging when the queue is free"],
        asks: 1,
        state: "waiting",
        here: false,
        likely: true,
      },
      {
        id: "i3",
        quote: "x".repeat(130),
        lines: ["x".repeat(130)],
        asks: 1,
        state: "open",
        here: false,
        likely: false,
      },
    ],
    closed: [
      {
        id: "c1",
        quote: "rename the card",
        closedAt: "2026-12-12T08:30:00.000Z",
        resolution: "done",
      },
    ],
    thread: { title: "Sidebar", decisions: [{ id: "d1", quote: "Ship it?" }], answers: [] },
    facts: [],
    messages: [
      {
        id: "m1",
        who: "agent",
        at: "2026-12-16T00:00:02.000Z",
        context: true,
        text: "y".repeat(700),
      },
      {
        id: "m2",
        who: "user",
        at: "2026-12-16T00:01:00.000Z",
        context: false,
        text: "please fix the sidebar",
      },
    ],
    labels: {},
  };

  it("renders the input as Codeguard's renderer does", () => {
    assert.strictEqual(
      renderInput(input),
      [
        "OPEN ITEMS",
        'i1 · "fix the sidebar" · asks 2 · open',
        'i2 · "deploy staging when the queue is free" · asks 1 · waiting',
        `i3 · "${"x".repeat(119)}…" · asks 1 · open`,
        "",
        "OPEN ITEMS LIKE THE NEW TEXT, every line",
        'i2.1 · "deploy staging when the queue is free"',
        "",
        "RECENTLY CLOSED",
        'c1 · "rename the card" · done 2026-12-12',
        "",
        "THREAD Sidebar",
        "its open items, every line:",
        'i1.1 · "fix the sidebar"',
        'i1.2 · "and its scroll on mobile"',
        "pending decisions:",
        'd1 · "Ship it?"',
        "answers waiting to be read:",
        "(none)",
        "",
        "CODE FACTS",
        "(none)",
        "",
        "PASS ask",
        "",
        "MESSAGES",
        "[m1] agent · 2026-12-16 00:00 (context)",
        `${"y".repeat(600)}…`,
        "",
        "[m2] user · 2026-12-16 00:01",
        "please fix the sidebar",
        "",
      ].join("\n"),
    );
  });

  it("keeps the pack fixed: the system prompt depends on the pack alone", () => {
    const system = renderSystem({
      version: "v1",
      instructions: "Read.\n",
      outputFormat: "{}",
      examples: [{ note: "a go", input: "MESSAGES\n", output: { requests: [] } }],
    });
    assert.strictEqual(
      system,
      'Read.\n\n# Output format\n\n{}\n\n# Examples\n\n## Example 1: a go\nInput:\nMESSAGES\nOutput:\n{"requests":[]}\n',
    );
  });
});

// The cases of codeguard agenda-assistant/eval/resolve.test.mjs, so both sides resolve alike.
describe("Agenda assistant answers", () => {
  it("locates a quote exactly, then across folded whitespace and typographic quotes, then by words", () => {
    const text = "I’d implement this in parallel with the existing system,\nthen retire it.";
    assert.deepStrictEqual(locate(text, "implement this"), { start: 4, end: 18, how: "exact" });
    const hit = locate(
      text,
      "I'd implement this in parallel with the existing system, then retire it.",
    );
    assert.strictEqual(hit?.how, "normalized");
    assert.strictEqual(text.slice(hit!.start, hit!.end), text);
    assert.strictEqual(locate(text, "build it now"), null);
    const ask =
      "we also discussed more ressources, e.g. tokens and human time etc! we discussed all this";
    const dropped = locate(ask, "we discussed more ressources, e.g. tokens and human time etc!");
    assert.strictEqual(dropped?.how, "fuzzy");
    assert.strictEqual(
      ask.slice(dropped!.start, dropped!.end),
      "we also discussed more ressources, e.g. tokens and human time etc",
    );
    const typo = locate("refunds req everywhwre?", "refunds req everywwhere?");
    assert.strictEqual(typo?.how, "fuzzy");
    assert.strictEqual(locate("refunds req everywhwre?", "refunds are all done"), null);
    assert.strictEqual(locate(text, ""), null);
  });

  it("takes the object out of a fenced answer", () => {
    assert.deepStrictEqual(parseAnswer('```json\n{"requests":[]}\n```'), { requests: [] });
    assert.throws(() => parseAnswer("nothing to report"));
  });

  const ctx = (pass: "ask" | "turn" = "turn"): ResolveContext => ({
    pass,
    messages: new Map([
      [
        "m1",
        {
          id: "msg-user",
          text: "ok ask dealer why he hasn't boutht it yet. it got told to buy when its cheap again!",
          who: "user",
        },
      ],
      ["m2", { id: "msg-agent", text: "Should I ask the dealer now?", who: "agent" }],
      [
        "m3",
        {
          id: "msg-check",
          text: "[T3 Code turn check, not the user] Review open requests",
          who: "other",
        },
      ],
    ]),
    items: new Map([["i1", "open-item:1"]]),
    decisions: new Map([["d1", "info:1"]]),
    answers: new Map(),
    facts: new Map(),
  });

  it("maps labels to ids and quotes to offsets", () => {
    const { result, errors } = resolveAnswer(
      {
        requests: [
          {
            message: "m1",
            kind: "work",
            lines: ["ask dealer why he hasn't boutht it yet"],
            match: { item: "i1", relation: "repeat" },
          },
        ],
        pending: [{ kind: "decide", message: "m2", quote: "Should I ask the dealer now?" }],
      },
      ctx(),
    );
    assert.deepStrictEqual(errors, []);
    assert.deepStrictEqual(result?.requests[0], {
      match: { itemId: "open-item:1", relation: "repeat" },
      kind: "work",
      messageId: "msg-user",
      lines: [{ start: 3, end: 41 }],
    });
    assert.deepStrictEqual(result?.pending[0], {
      kind: "decide",
      messageId: "msg-agent",
      start: 0,
      end: 28,
    });
    assert.strictEqual(result?.outcome, null);
  });

  it.each([
    [
      "not the user's words",
      { requests: [{ message: "m3", kind: "work", lines: ["Review open requests"], match: null }] },
    ],
    [
      "a quote not in the message",
      { requests: [{ message: "m1", kind: "work", lines: ["buy it now"], match: null }] },
    ],
    [
      "an unknown item",
      {
        requests: [
          {
            message: "m1",
            kind: "work",
            lines: ["ask dealer"],
            match: { item: "i9", relation: "repeat" },
          },
        ],
      },
    ],
    [
      "an agent answering a decision",
      { answers: [{ decision: "d1", message: "m2", quote: "Should I", verdict: "go" }] },
    ],
    [
      "the user's words as pending",
      { pending: [{ kind: "decide", message: "m1", quote: "ask dealer" }] },
    ],
    [
      "an outcome that is no answer",
      {
        outcome: {
          kind: "result",
          message: "m2",
          quote: "Should I",
          question: { message: "m1", quote: "ask dealer" },
        },
      },
    ],
    [
      "more than 16 entries",
      {
        requests: Array.from({ length: 17 }, () => ({
          message: "m1",
          kind: "work",
          lines: ["ask dealer"],
          match: null,
        })),
      },
    ],
  ])("applies nothing for %s", (_, answer) => {
    const resolved = resolveAnswer(answer, ctx());
    assert.strictEqual(resolved.result, null);
    assert.isAbove(resolved.errors.length, 0);
  });

  it("holds a new question of the ask pass for the turn pass; a repeat of an item counts at once", () => {
    const resolved = resolveAnswer(
      {
        requests: [
          { message: "m1", kind: "question", lines: ["why he hasn't boutht it yet"], match: null },
          {
            message: "m1",
            kind: "question",
            lines: ["ask dealer"],
            match: { item: "i1", relation: "repeat" },
          },
        ],
      },
      ctx("ask"),
    );
    assert.deepStrictEqual(resolved.errors, []);
    assert.strictEqual(resolved.deferred, 1);
    assert.strictEqual(resolved.result?.requests.length, 1);
    assert.strictEqual(
      resolveAnswer(
        { requests: [{ message: "m1", lines: ["ask dealer"], match: null }] },
        ctx("ask"),
      ).result,
      null,
    );
  });

  it("reads an item named by one of its lines as the item; leaves out a wrong optional about", () => {
    const resolved = resolveAnswer(
      {
        requests: [
          {
            message: "m1",
            kind: "work",
            lines: ["ask dealer"],
            match: { item: "i1.2", relation: "refines" },
          },
        ],
        pending: [
          { kind: "decide", message: "m2", quote: "Should I ask the dealer now?", about: "d1" },
        ],
      },
      ctx(),
    );
    assert.deepStrictEqual(resolved.errors, []);
    assert.strictEqual(resolved.result?.requests[0]?.match?.itemId, "open-item:1");
    assert.strictEqual(resolved.result?.pending[0]?.about, undefined);
    assert.strictEqual(resolved.warnings.length, 1);
  });

  it("takes an empty answer as nothing changed", () => {
    const resolved = resolveAnswer({}, ctx());
    assert.deepStrictEqual(resolved.errors, []);
    assert.strictEqual(resolved.result?.requests.length, 0);
  });
});

describe("Agenda assistant passes", () => {
  const message = (sequence: number, who: "user" | "agent" | "other", runId: string | null) => ({
    id: `m${sequence}`,
    who,
    sequence,
    runId,
    at: `2026-12-16T00:00:${String(sequence).padStart(2, "0")}Z`,
    text: `text ${sequence}`,
  });

  it("reads a user message at once and a run once when it settles, after the thread's offset", () => {
    const passes = planThreadPasses(
      [
        message(1, "agent", "r0"),
        message(2, "user", null),
        message(3, "agent", "r1"),
        message(4, "user", null),
        message(5, "agent", "r1"),
        message(6, "other", null),
        message(7, "agent", "r2"),
      ],
      2,
    );
    assert.deepStrictEqual(
      passes.map((pass) => [pass.pass, pass.fromSequence, pass.uptoSequence]),
      [
        ["ask", 2, 2],
        ["ask", 4, 4],
        ["turn", 2, 5],
        ["turn", 6, 7],
      ],
    );
    assert.deepStrictEqual(
      passes[1]!.messages.map((entry) => [entry.id, entry.context]),
      [
        ["m2", true],
        ["m3", true],
        ["m4", false],
      ],
    );
    // A steer inside the run is part of the turn pass; the run before the offset is not.
    assert.deepStrictEqual(
      passes[2]!.messages.map((entry) => entry.id),
      ["m2", "m3", "m4", "m5"],
    );
    assert.strictEqual(passes[3]!.since, passes[2]!.at);
  });
});
