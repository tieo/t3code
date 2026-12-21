import { assert, describe, it } from "@effect/vitest";
import type { AgendaAssistantInput } from "@t3tools/contracts";

import {
  applyMatch,
  confirmsCandidate,
  checkRequestOwnership,
  finishReplayAsk,
  locate,
  matchInputFor,
  renderCall,
  renderMatchCall,
  replayCloseCheck,
  verifyReplayReopen,
  parseAnswer,
  planThreadPasses,
  renderInput,
  renderSystem,
  type ResolveContext,
  hrefIn,
  itemStateText,
  pickOption,
  recommendedIn,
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
    assert.deepStrictEqual(locate(text, "Implement This"), {
      start: 4,
      end: 18,
      how: "normalized",
    });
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
      [
        "m2",
        {
          id: "msg-agent",
          text: "Should I ask the dealer now?",
          who: "agent",
          at: "2026-12-17T10:00:00.000Z",
        },
      ],
      [
        "m4",
        {
          id: "msg-work",
          text: "Asking the dealer takes about 2 h; blocked until the shop opens.",
          who: "agent",
          at: "2026-12-17T10:00:00.000Z",
        },
      ],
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
    closed: new Set(),
  });

  it("keeps new work when a grouped refinement cites an already stored neighboring message", () => {
    const turn = ctx();
    const text = "and with sparkling as i said";
    const source = { id: "original", text, who: "user", context: false };
    const pool = [
      {
        ref: "open-item:1",
        lines: [text],
        state: "open",
        firstAt: "",
        thread: "",
        sources: [{ messageId: source.id, start: 0, end: text.length, quote: text }],
      },
    ];
    const messages = new Map(turn.messages);
    messages.set("m5", source);
    const request = {
      message: "m1",
      kind: "work",
      match: { item: "i1", relation: "refines" },
      lines: ["ok ask dealer", text],
    };
    const body = { requests: [request] };
    const context = { ...turn, messages, pool };
    const resolved = resolveAnswer(body, context);
    assert.deepStrictEqual(resolved.result?.requests[0]?.lines, [{ start: 0, end: 13 }]);
    assert.lengthOf(resolved.warnings, 1);
    assert.isNull(resolveAnswer(body, { ...context, pool: [] }).result);
    assert.isNull(resolveAnswer(body, { ...context, pass: "ask" }).result);
    for (const other of [
      { ...source, who: "agent" },
      { ...source, context: true },
      { ...source, id: "wrong" },
      { ...source, text: "edited " + text },
    ]) {
      assert.isNull(
        resolveAnswer(body, { ...context, messages: new Map(messages).set("m5", other) }).result,
      );
    }
    assert.isNull(
      resolveAnswer(body, {
        ...context,
        messages: new Map(messages).set("m6", { ...source, id: "second" }),
      }).result,
    );
  });

  it("ignores invented work in an automated turn and binds a copied quote only to one real agent span", () => {
    const turn = ctx();
    const messages = new Map(turn.messages);
    messages.delete("m1");
    const quote = "blocked until the shop opens";
    const requests = [{ kind: "work", message: "m99", lines: ["start a new task"], match: null }];
    const findings = [{ message: "m4", quote }];
    const valid = resolveAnswer({ requests, findings }, { ...turn, messages });
    assert.deepEqual(valid.result?.requests, []);
    assert.lengthOf(valid.result!.findings, 1);
    assert.isNull(resolveAnswer({ requests, findings }, turn).result);
    const states = [
      { item: "i1", state: "blocked", blocked: { on: "job", message: quote, quote } },
    ];
    const read = () => resolveAnswer({ states }, { ...turn, messages }).result;
    assert.equal(read()?.states[0]?.blockedOn?.messageId, "msg-work");
    messages.set("m5", { id: "another", who: "agent", text: quote });
    assert.isNull(read());
    messages.set("m5", { id: "user", who: "user", text: quote });
    assert.isNull(read());
    messages.delete("m5");
    messages.set("m4", { id: "twice", who: "agent", text: quote + " " + quote });
    assert.isNull(read());
    messages.set("m4", { id: "old", who: "agent", text: quote, context: true });
    assert.isNull(read());
  });

  it("omits an internal answer only when the turn contains no human question source", () => {
    const turn = ctx();
    const messages = new Map(turn.messages);
    messages.delete("m1");
    const outcome = {
      kind: "answer",
      message: "m4",
      quote: "Asking the dealer takes about 2 h",
      question: { message: "m3", quote: "Review open requests" },
    };
    const findings = [{ message: "m4", quote: "blocked until the shop opens" }];
    const resolved = resolveAnswer({ outcome, findings }, { ...turn, messages });
    assert.isNull(resolved.result?.outcome);
    assert.lengthOf(resolved.warnings, 1);
    assert.lengthOf(resolved.result!.findings, 1);
    const paraphrase = {
      ...outcome,
      question: { ...outcome.question, quote: "Check everything outstanding" },
    };
    const retried = resolveAnswer({ outcome: paraphrase, findings }, { ...turn, messages });
    assert.isNull(retried.result?.outcome);
    assert.lengthOf(retried.result!.findings, 1);
    assert.match(retried.warnings[0]!, /uncited/);
    assert.isNull(resolveAnswer({ outcome: paraphrase, findings }, turn).result);
    assert.isNull(resolveAnswer({ outcome }, turn).result);
    assert.isNull(
      resolveAnswer({ outcome: { ...outcome, quote: "invented" } }, { ...turn, messages }).result,
    );
    const question = { message: "m1", quote: "ask dealer" };
    assert.strictEqual(
      resolveAnswer({ outcome: { ...outcome, question } }, turn).result?.outcome?.question
        .messageId,
      "msg-user",
    );
  });

  it("preserves cited internal findings beside a paraphrase without weakening user-facing checks", () => {
    const turn = ctx();
    const messages = new Map(turn.messages);
    messages.delete("m1");
    const cited = { message: "m4", quote: "blocked until the shop opens" };
    const paraphrase = { message: "m4", quote: "waiting for opening time" };
    const findings = [paraphrase, cited];
    const resolved = resolveAnswer({ findings }, { ...turn, messages });
    assert.lengthOf(resolved.result!.findings, 1);
    assert.match(resolved.warnings[0]!, /findings\[0\].*quote/);
    assert.isNull(resolveAnswer({ findings }, turn).result);
    for (const invalid of [[paraphrase], [{ ...cited, message: "unknown" }, cited]]) {
      assert.isNull(resolveAnswer({ findings: invalid }, { ...turn, messages }).result);
    }
  });

  it("maps a prompt position for waivers and facts and refuses an absent position", () => {
    const context = {
      ...ctx(),
      facts: new Map([["f1", "job:verified"]]),
      pool: [
        {
          ref: "open-item:1",
          lines: ["first", "second"],
          lineIds: [2, 7],
          thread: "work",
          firstAt: "",
          state: "open",
        },
      ],
    };
    const resolve = (line: string | number) =>
      resolveAnswer(
        {
          waives: [{ item: "i1", line, message: "m1", quote: "ok" }],
          evidence: [{ item: "i1", line, fact: "f1" }],
        },
        context,
      );
    assert.strictEqual(resolve("2").result?.waives[0]?.lineId, 7);
    assert.strictEqual(resolve(1).result?.evidence[0]?.lineId, 2);
    for (const bad of [0, -1, 1.5, 7, "2.0", ""]) assert.isNull(resolve(bad).result);
  });

  it("only treats a verbatim restatement of the entire open group as a repeat", () => {
    const lines = ["Add coverage", "verify the archive"];
    const exact = lines.join(" and ");
    const resolve = (
      text: string,
      existing = lines,
      quotes = lines,
      state = "open",
      relation = "refines",
    ) => {
      const request = {
        message: "m1",
        kind: "work",
        lines: quotes,
        match: { item: "i1", relation },
      };
      const { result } = resolveAnswer(
        { requests: [request] },
        {
          ...ctx("ask"),
          messages: new Map([["m1", { id: "request", who: "user", text }]]),
          pool: [
            {
              ref: "open-item:1",
              lines: existing,
              state,
              thread: "thread",
              firstAt: "2026-12-17T10:00:00Z",
            },
          ],
        },
      );
      return result?.requests[0];
    };
    const relation = (...args: Parameters<typeof resolve>) => resolve(...args)?.match?.relation;
    for (const label of ["repeat", "refines"]) {
      const text = "  " + exact + " by tomorrow.";
      const changed = resolve(text, lines, lines, "open", label);
      assert.equal(changed?.match?.relation, "refines");
      assert.deepStrictEqual(
        changed?.lines.map((l) => text.slice(l.start, l.end)),
        ["by tomorrow"],
      );
    }
    const deadline = exact + " by tomorrow";
    const separate = resolve(deadline, lines, [...lines, "by tomorrow"], "open", "repeat");
    assert.equal(separate?.match?.relation, "refines");
    assert.deepStrictEqual(
      separate?.lines.map((l) => deadline.slice(l.start, l.end)),
      ["by tomorrow"],
    );
    assert.isUndefined(
      relation(exact + " on Windows", lines, [...lines, "on Windows"], "open", "repeat"),
    );
    const platform = exact + " on Windows.";
    const changed = resolve(platform, lines, ["Add coverage", "verify the archive on Windows"]);
    assert.deepStrictEqual(
      changed?.lines.map((l) => platform.slice(l.start, l.end)),
      ["verify the archive on Windows"],
    );
    assert.equal(relation(exact), "repeat");
    assert.equal(relation(exact + "."), "repeat");
    assert.isUndefined(relation(exact + " on Windows."));
    assert.isUndefined(relation(exact + " but stop"));
    assert.isUndefined(relation(exact + " by tomorrow unless I cancel"));
    for (const text of ["Only " + exact, exact + " by tomorrow", lines.join(" instead of ")]) {
      assert.equal(relation(text), "refines");
    }
    assert.equal(relation(exact, lines.slice(0, 1)), "refines");
    assert.equal(relation(exact, lines, lines.slice(0, 1)), "refines");
    assert.equal(relation(exact, [...lines].reverse()), "refines");
    assert.equal(relation(exact, lines, lines, "closed done"), "refines");
  });

  it("rejoins split repeats and quoted changes only for one unambiguous group", () => {
    const lines = ["Build the package", "inspect the archive"];
    const exact = lines.join(" and ");
    const owner = {
      ref: "open-item:1",
      lines,
      state: "open",
      thread: "thread",
      firstAt: "2026-12-17T10:00:00Z",
    };
    const resolve = (text: string, pool = [owner], tail = "") =>
      resolveAnswer(
        {
          requests: lines.map((line, i) => ({
            message: "m1",
            kind: "work",
            lines: [i === 0 ? line : line + tail],
            match: i === 0 ? { item: "i1", relation: "repeat" } : null,
          })),
        },
        {
          ...ctx("ask"),
          pool,
          messages: new Map([["m1", { id: "ask", who: "user", text }]]),
        },
      ).result?.requests;
    assert.deepStrictEqual(
      resolve(exact)?.map((q) => q.lines.length),
      [2],
    );
    assert.lengthOf(resolve(exact + " on Linux")!, 2);
    for (const tail of [" by Tuesday", " on Linux", " on macOS 15"]) {
      const text = "  " + exact + tail + ".";
      assert.deepStrictEqual(resolve(text, [owner], tail), [
        {
          kind: "work",
          messageId: "ask",
          match: { itemId: owner.ref, relation: "refines" },
          lines: [{ start: text.indexOf(lines[1]!), end: text.length - 1 }],
        },
      ]);
    }
    for (const line of ["inspect the archive", "inspect the archive on Linux"]) {
      const other = { ...owner, ref: "other", lines: [line] };
      assert.lengthOf(resolve(exact + " on Linux", [owner, other], " on Linux")!, 2);
    }
    const extra = " on Linux and publish it";
    assert.lengthOf(resolve(exact + extra, [owner], extra)!, 2);
    assert.lengthOf(resolve(exact, [owner, { ...owner, ref: "other", lines: lines.slice(1) }])!, 2);
  });

  it("keeps a repeated clause with its sole owner and rejects ambiguous asks", () => {
    const a = "Add coverage";
    const b = "verify the archive";
    const text = a + " and " + b;
    const context = {
      ...ctx("ask"),
      items: new Map([
        ["i1", "coverage"],
        ["i2", "archive"],
        ["i3", "other"],
      ]),
      messages: new Map([["m1", { id: "request", who: "user", text }]]),
    };
    const repeat = (item: string, ...lines: string[]) => ({
      message: "m1",
      kind: "work",
      lines,
      match: { item, relation: "repeat" },
    });
    for (const requests of [
      [repeat("i1", a, b), repeat("i2", b)],
      [repeat("i2", b), repeat("i1", b, a)],
    ]) {
      const { result, warnings } = resolveAnswer({ requests }, context);
      assert.deepStrictEqual(
        Object.fromEntries(
          result!.requests.map((q) => [
            q.match!.itemId,
            q.lines.map((line) => text.slice(line.start, line.end)),
          ]),
        ),
        { coverage: [a], archive: [b] },
      );
      assert.lengthOf(warnings, 1);
    }
    for (const requests of [
      [repeat("i1", a, b), repeat("i2", a, b)],
      [repeat("i1", a), repeat("i2", a)],
      [repeat("i1", a, b), repeat("i2", b), repeat("i3", a)],
      [repeat("i1", a), repeat("i2", text)],
    ]) {
      assert.isNull(resolveAnswer({ requests }, context).result);
    }
    const grouped = resolveAnswer({ requests: [repeat("i1", a, b)] }, context);
    assert.lengthOf(grouped.result!.requests[0]!.lines, 2);
  });

  it("binds structured answers and completions to the exact source even if it is absent", () => {
    const quote = "Plugged in, go ahead";
    const messages = new Map([
      ["m1", { id: "message:info-answer:info:one", who: "user", text: quote }],
    ]);
    for (const field of ["answers", "done"]) {
      const check = (target: string) =>
        resolveAnswer(
          { [field]: [{ message: "m1", decision: "d1", quote, verdict: "go" }] },
          { ...ctx("ask"), messages, decisions: new Map([["d1", target]]) },
        );
      assert.isNotNull(check("info:one").result);
      const wrong = check("info:one-more");
      assert.isNull(wrong.result);
      assert.match(wrong.errors.join(" "), /another card/);
    }
  });

  it("keeps an approval pending without offering its own action as a choice", () => {
    const resolve = (quote: string, action: string) => {
      const text = "Tests passed. " + quote;
      const { result } = resolveAnswer(
        { pending: [{ kind: "decide", message: "m2", quote, options: [{ quote: action }] }] },
        { ...ctx(), messages: new Map([["m2", { id: "agent", who: "agent", text }]]) },
      );
      assert.lengthOf(result!.pending, 1);
      const pending = result!.pending[0]!;
      assert.equal(text.slice(pending.start, pending.end), quote);
      return pending;
    };
    assert.notProperty(resolve("Should I deploy the fix now?", "deploy the fix now"), "options");
    assert.equal(
      resolve("Should I deploy now or wait?", "deploy now").options?.[0]?.label,
      "deploy now",
    );
    const link = "use [the mock](file:///m/a.html)";
    assert.equal(resolve("Should we " + link + "?", link).options?.[0]?.href, "file:///m/a.html");
  });

  it("reads a decision's options as quotes, with the link and certainty code finds in each", () => {
    const text =
      "Which layout?\n- A: Stream [mock](file:///srv/mocks/a.html) (Recommended, 80 %)\n- B: Board, see /srv/mocks/b.html\n- C: Columns";
    const decisionCtx: ResolveContext = {
      ...ctx(),
      messages: new Map([
        ["m2", { id: "msg-agent", text, who: "agent", at: "2026-12-17T10:00:00.000Z" }],
        ["m1", { id: "msg-user", text: "go with the second", who: "user" }],
      ]),
      decisionOptions: new Map([
        [
          "d1",
          [
            { id: "o-a", label: "A: Stream" },
            { id: "o-b", label: "B: Board" },
            { id: "o-c", label: "C: Columns" },
          ],
        ],
      ]),
    };
    const { result, errors } = resolveAnswer(
      {
        pending: [
          {
            kind: "decide",
            message: "m2",
            quote: "Which layout?",
            options: [
              { quote: "A: Stream [mock](file:///srv/mocks/a.html) (Recommended, 80 %)" },
              { quote: "B: Board" },
              { quote: "C: Columns" },
            ],
          },
        ],
        answers: [
          {
            decision: "d1",
            message: "m1",
            quote: "go with the second",
            verdict: "go",
            option: { quote: "the second" },
          },
        ],
      },
      decisionCtx,
    );
    assert.deepStrictEqual(errors, []);
    const options = result?.pending[0]?.options ?? [];
    assert.deepStrictEqual(
      options.map((option) => [
        option.id,
        option.label,
        option.href ?? null,
        option.recommended ?? null,
      ]),
      [
        [
          `msg-agent:${text.indexOf("A: Stream")}`,
          "A: Stream [mock](file:///srv/mocks/a.html) (Recommended, 80 %)",
          "file:///srv/mocks/a.html",
          { certainty: 80 },
        ],
        [`msg-agent:${text.indexOf("B: Board")}`, "B: Board", "/srv/mocks/b.html", null],
        [`msg-agent:${text.indexOf("C: Columns")}`, "C: Columns", null, null],
      ],
    );
    assert.strictEqual(result?.answers[0]?.option, "o-b");
  });

  it("picks the option a reply names, never by a stray ordinal or an inherited name", () => {
    const options = [
      { id: "1", label: "A) run the Haiku sweep" },
      { id: "2", label: "B) ship it" },
    ];
    assert.strictEqual(pickOption("first do the Haiku sweep, then B", options)?.id, "2");
    assert.strictEqual(pickOption("the first", options)?.id, "1");
    assert.strictEqual(pickOption("constructor, option b", options)?.id, "2");
    assert.strictEqual(pickOption("toString", options), null);
    assert.strictEqual(recommendedIn("B (Recommended)")?.certainty, null);
    assert.strictEqual(recommendedIn("B"), undefined);
    assert.strictEqual(hrefIn("see [x](./a.html).", 0, 3), "./a.html");
  });

  it("keeps what the session says of an item: its state, on whom it waits, and a stated estimate", () => {
    const { result, errors, warnings } = resolveAnswer(
      {
        states: [
          {
            item: "i1",
            state: "blocked",
            blocked: { on: "external", message: "m4", quote: "until the shop opens" },
          },
        ],
        etas: [
          { item: "i1", message: "m4", quote: "about 2 h", at: "2026-12-17T12:00:00Z" },
          // Before its message, and a year after it: no estimate, and the answer still stands.
          { item: "i1", message: "m4", quote: "about 2 h", at: "2026-12-17T09:00:00Z" },
          { item: "i1", message: "m4", quote: "about 2 h", at: "2027-12-17T09:00:00Z" },
        ],
      },
      ctx(),
    );
    assert.deepStrictEqual(errors, []);
    assert.strictEqual(warnings.length, 2);
    assert.deepStrictEqual(result?.states, [
      {
        itemId: "open-item:1",
        state: "blocked",
        blockedOn: { kind: "external", ref: null, messageId: "msg-work", start: 43, end: 63 },
      },
    ]);
    assert.deepStrictEqual(result?.etas, [
      {
        itemId: "open-item:1",
        at: "2026-12-17T12:00:00.000Z",
        messageId: "msg-work",
        start: 24,
        end: 33,
      },
    ]);
    // A user message is no estimate source; an ask pass makes no states at all.
    assert.strictEqual(
      resolveAnswer({ states: [{ item: "i1", state: "in_progress" }] }, ctx("ask")).result?.states
        .length,
      0,
    );
    assert.isNull(resolveAnswer({ states: [{ item: "i1", state: "done" }] }, ctx()).result);
  });

  it("keeps the agent's promises, findings and what it says of a line, from its own messages only", () => {
    const { result, errors, warnings } = resolveAnswer(
      {
        promises: [
          { message: "m4", quote: "Asking the dealer" },
          { message: "m1", quote: "ask dealer" },
        ],
        evidence: [
          { item: "i1", line: 1, message: "m4", quote: "blocked", verdict: "deferred" },
          { item: "i1", line: 1, message: "m4", quote: "blocked", verdict: "maybe" },
          { item: "i1", line: 1, message: "m4", quote: "about 2 h" },
        ],
      },
      ctx(),
    );
    assert.deepStrictEqual(errors, []);
    assert.strictEqual(warnings.length, 2);
    assert.deepStrictEqual(result?.promises, [{ messageId: "msg-work", start: 0, end: 17 }]);
    assert.deepStrictEqual(
      result?.evidence.map((entry) => entry.verdict ?? "done"),
      ["deferred", "done"],
    );
    assert.strictEqual(
      resolveAnswer({ promises: [{ message: "m4", quote: "Asking the dealer" }] }, ctx("ask"))
        .result?.promises.length,
      0,
    );
    const found = resolveAnswer(
      {
        findings: [
          { message: "m4", quote: "blocked until the shop opens" },
          { message: "m1", quote: "ask dealer" },
        ],
      },
      ctx(),
    );
    assert.deepStrictEqual(found.result?.findings, [{ messageId: "msg-work", start: 35, end: 63 }]);
    assert.strictEqual(
      resolveAnswer({ findings: [{ message: "m4", quote: "blocked" }] }, ctx("ask")).result
        ?.findings.length,
      0,
    );
  });

  it("reads an item's state the way the owning session left it", () => {
    const at = "2026-12-17T12:00:00.000Z";
    const base = {
      workState: null,
      blockedOn: null,
      waitUntil: null,
      etaAt: null,
      etaStatus: "none",
      etaSince: null,
    };
    assert.strictEqual(itemStateText(base, at), "open");
    assert.strictEqual(itemStateText({ ...base, origin: "promise", asks: 1 }, at), "open");
    assert.strictEqual(itemStateText({ ...base, origin: "promise" }, at), "promised, open");
    assert.strictEqual(
      itemStateText({ ...base, waitUntil: "2026-12-18T09:30:00.000Z" }, at),
      "waiting until 2026-12-18 09:30 UTC",
    );
    assert.strictEqual(itemStateText({ ...base, workState: "needs_user" }, at), "needs you");
    assert.strictEqual(
      itemStateText({ ...base, workState: "in_progress" }, at),
      "in progress, no eta",
    );
    assert.strictEqual(
      itemStateText(
        {
          ...base,
          workState: "in_progress",
          etaAt: "2026-12-17T14:00:00.000Z",
          etaStatus: "stated",
        },
        at,
      ),
      "in progress, eta 2026-12-17 14:00 UTC",
    );
    assert.strictEqual(
      itemStateText(
        {
          ...base,
          workState: "blocked",
          blockedOn: "the release",
          etaAt: "2026-12-17T11:00:00.000Z",
          etaStatus: "stated",
        },
        at,
      ),
      "blocked on the release, eta overdue since 2026-12-17 11:00 UTC",
    );
    assert.strictEqual(
      itemStateText({ ...base, workState: "in_progress", etaStatus: "asked" }, at),
      "in progress, eta asked",
    );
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

  it("drops evidence with an empty item while keeping the rest, and still rejects unknown items", () => {
    const kept = resolveAnswer(
      {
        evidence: [
          { item: "", line: 1, message: "m2", quote: "Should I" },
          { item: null, line: 1, message: "m2", quote: "Should I" },
          { line: 1, message: "m2", quote: "Should I" },
        ],
        findings: [{ message: "m2", quote: "Should I" }],
      },
      ctx(),
    );
    assert.deepStrictEqual(kept.errors, []);
    assert.strictEqual(kept.warnings.length, 3);
    assert.deepStrictEqual(kept.result?.evidence, []);
    assert.strictEqual(kept.result?.findings.length, 1);

    const unknown = resolveAnswer(
      { evidence: [{ item: "i9", line: 1, message: "m2", quote: "Should I" }] },
      ctx(),
    );
    assert.strictEqual(unknown.result, null);
    assert.include(unknown.errors[0] ?? "", 'unknown item "i9"');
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

  it("keeps only the unanswered part when a turn also lists the answered question", () => {
    const question = "why he hasn't boutht it yet";
    const { result } = resolveAnswer(
      {
        requests: [
          { message: "m1", kind: "question", lines: [question], match: null },
          {
            message: "m1",
            kind: "question",
            lines: [question, "when its cheap again"],
            match: null,
          },
          { message: "m1", kind: "work", lines: ["ask dealer"], match: null },
        ],
        outcome: {
          kind: "answer",
          message: "m4",
          quote: "blocked until the shop opens",
          question: { message: "m1", quote: question },
        },
      },
      ctx(),
    );
    assert.isNotNull(result?.outcome);
    assert.deepStrictEqual(
      result?.requests.map((r) => [r.kind, r.lines.length]),
      [
        ["question", 1],
        ["work", 1],
      ],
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

  it("leaves out a request from words not his; a closed item takes only a reopen", () => {
    const base = ctx();
    const items = new Map(base.items);
    items.set("c1", "open-item:closed");
    const resolved = resolveAnswer(
      {
        requests: [
          { message: "m3", kind: "work", lines: ["Review open requests"], match: null },
          {
            message: "m1",
            kind: "work",
            lines: ["ask dealer"],
            match: { item: "c1", relation: "refines" },
          },
          {
            message: "m1",
            kind: "work",
            lines: ["buy when its cheap"],
            match: { item: "c1", relation: "reopen" },
          },
        ],
      },
      { ...base, items, closed: new Set(["c1"]) },
    );
    assert.deepStrictEqual(resolved.errors, []);
    assert.strictEqual(resolved.result?.requests.length, 2);
    assert.strictEqual(resolved.result?.requests[0]?.match, null);
    assert.deepStrictEqual(resolved.result?.requests[1]?.match, {
      itemId: "open-item:closed",
      relation: "reopen",
    });
    assert.strictEqual(resolved.warnings.length, 2);
  });

  it("keeps instructions about an attached thread without giving its name a task", () => {
    const base = ctx("ask");
    const messages = new Map(base.messages);
    const link = "[Tools](t3-context://v1/thread/thread_tools)";
    const text = `Measure time spent. ${link} Review the workflow.`;
    messages.set("m4", { id: "msg-link", text, who: "user" });
    const request = (lines: string[]) => ({ message: "m4", kind: "work", lines, match: null });
    const resolved = resolveAnswer(
      {
        requests: [
          request(["Measure time spent", "Tools", "Review the workflow"]),
          request([link]),
        ],
      },
      { ...base, messages },
    );
    assert.deepStrictEqual(resolved.errors, []);
    assert.deepStrictEqual(
      resolved.result?.requests.map((r) => r.lines.map((l) => text.slice(l.start, l.end))),
      [["Measure time spent", "Review the workflow"]],
    );
    const full = resolveAnswer({ requests: [request([text])] }, { ...base, messages });
    assert.deepStrictEqual(full.result?.requests[0]?.lines, [{ start: 0, end: text.length }]);
  });

  it("makes no request of a slash command", () => {
    const base = ctx();
    const messages = new Map(base.messages);
    messages.set("m4", { id: "msg-cmd", text: "/catch-up", who: "user" });
    const resolved = resolveAnswer(
      { requests: [{ message: "m4", kind: "work", lines: ["/catch-up"], match: null }] },
      { ...base, messages },
    );
    assert.deepStrictEqual(resolved.errors, []);
    assert.strictEqual(resolved.result?.requests.length, 0);
  });

  it("forwards trimmed summary, context, and option description without requiring verbatim quotes", () => {
    const base = ctx();
    const messages = new Map(base.messages);
    messages.set("m4", {
      id: "msg-dec",
      text: "Which deploy path? Option A or Option B?",
      who: "agent",
    });
    const resolved = resolveAnswer(
      {
        pending: [
          {
            kind: "decide",
            message: "m4",
            quote: "Which deploy path?",
            summary: "  Pick deploy path for tonight  ",
            context: "  Release train is blocked until a path is chosen.  ",
            options: [
              { quote: "Option A", description: "  Canary first on host-a  " },
              { quote: "Option B", description: "   " },
            ],
          },
        ],
      },
      { ...base, messages },
    );
    assert.deepStrictEqual(resolved.errors, []);
    const pending = resolved.result?.pending[0];
    assert.strictEqual(pending?.summary, "Pick deploy path for tonight");
    assert.strictEqual(pending?.context, "Release train is blocked until a path is chosen.");
    assert.strictEqual(pending?.options?.[0]?.description, "Canary first on host-a");
    assert.strictEqual(pending?.options?.[1]?.description, undefined);
  });
});

// The cases of codeguard agenda-assistant/eval/match.test.mjs.
describe("Agenda assistant match step", () => {
  const message = {
    id: "msg",
    at: "2026-12-17T10:43:00Z",
    text: "Didn't we discuss once having like an assistant thing that could also drive the sidebar? a haiku session that extracts from the chat the sidebar",
  };
  const input: AgendaAssistantInput = {
    pass: "ask",
    items: [
      {
        id: "i1",
        quote: "let the haiku agent go through all the sessions",
        lines: ["let the haiku agent go through all the sessions"],
        asks: 1,
        state: "open",
        here: false,
        likely: false,
      },
      {
        id: "i2",
        quote: "fix the printer",
        lines: ["fix the printer"],
        asks: 1,
        state: "open",
        here: false,
        likely: false,
      },
    ],
    closed: [{ id: "c1", quote: "old", closedAt: "2026-12-12T00:00:00Z", resolution: "done" }],
    thread: { title: "Codeguard", decisions: [], answers: [] },
    facts: [],
    messages: [],
    labels: { i1: "open-item:sweep", i2: "open-item:other", c1: "open-item:closed" },
  };
  const pool = [
    {
      ref: "open-item:sweep",
      lines: [
        "let the haiku agent go through all the sessions since the last catch up",
        "extract the sidebar from the chat",
      ],
      thread: "Codeguard",
      firstAt: "2026-12-11",
      state: "open",
    },
    {
      ref: "open-item:other",
      lines: ["fix the printer"],
      thread: "CAD",
      firstAt: "2026-12-11",
      state: "open",
    },
  ];
  const empty = {
    requests: [],
    drops: [],
    waives: [],
    answers: [],
    pending: [],
    done: [],
    evidence: [],
    promises: [],
    findings: [],
    ends: [],
    waits: [],
    states: [],
    etas: [],
    outcome: null,
  };

  it("keeps an unverified deliverable open even if the cached check says done", () => {
    const pack = { version: "v", instructions: "Check.", outputFormat: "{}", examples: [] };
    const check = {
      thread: "Coverage",
      latestAsk: "Add coverage and audit",
      lines: [
        { line: 1, quote: "Add coverage" },
        { line: 2, quote: "audit" },
      ],
      evidence: [{ line: 2, named: "archive", resolved: "verified" }],
    };
    const audit = { line: 2, done: true, reason: "archive verified" };
    const missing = { line: 1, done: false, reason: "no coverage receipt" };
    const run = (lines: unknown[]) => replayCloseCheck(pack, check, () => ({ lines }));
    assert.deepStrictEqual(run([missing, audit])?.lines, [missing, audit]);
    for (const invalid of [[audit], [audit, audit], [{ ...missing, done: true }, audit]])
      assert.isNull(run(invalid));
  });

  it("requires a quoted challenge before reopening and restores independent work after matching", () => {
    const closed = [
      {
        ref: "open-item:closed",
        state: "closed done",
        thread: "Charts",
        firstAt: message.at,
        lines: ["Make charts"],
      },
    ];
    const own = { ...message, text: "Those charts are still blank" };
    const result = applyMatch(input, empty, own, { item: "c1" }).result;
    const answer = { result, errors: [], warnings: [], normalized: 0, deferred: 0 };
    const decision = {
      completedOutcome: "Charts",
      requestedOutcome: "Correct charts",
      relation: "same",
      challengeQuote: "still blank",
    };
    assert.equal(verifyReplayReopen(input, closed, own, answer, () => decision).result, result);
    for (const bad of [
      null,
      {},
      { ...decision, challengeQuote: "not in the message" },
      { ...decision, relation: "uncertain" },
    ]) {
      assert.isNull(verifyReplayReopen(input, closed, own, answer, () => bad).result);
    }
    const distinct = () => ({ ...decision, relation: "distinct", challengeQuote: null });
    assert.isNull(
      verifyReplayReopen(input, closed, own, answer, distinct).result?.requests[0]?.match,
    );
    assert.equal(verifyReplayReopen(input, closed, own, answer, distinct, empty).result, empty);
    const claimed = {
      ...answer,
      result: {
        ...result,
        evidence: [{ itemId: "open-item:closed", lineId: 1, factRef: "job:charts" }],
      },
    };
    assert.isNull(verifyReplayReopen(input, closed, own, claimed, distinct).result);
  });

  it("defers weak question links but retains explicit output requests in replay", () => {
    const resolve = (text: string, raw: unknown, repeat = false) => {
      const own = { ...message, text };
      const result = repeat
        ? applyMatch(input, empty, own, { item: "i1", relation: "repeat" }).result
        : empty;
      return finishReplayAsk(input, own, raw, {
        result,
        deferred: 0,
        warnings: [],
        errors: [],
        normalized: 0,
      });
    };
    for (const text of ["memory?", "im back. decisions? mocks?"]) {
      const deferred = resolve(text, {}, true);
      assert.equal(deferred.deferred, 1);
      assert.deepStrictEqual(deferred.result?.requests, []);
    }
    assert.equal(resolve("haiku? sessions?", {}, true).result?.requests.length, 1);
    const text = "ok give me the decisions visually";
    assert.deepStrictEqual(resolve(text, {}).result?.requests, [
      { kind: "work", match: null, messageId: message.id, lines: [{ start: 0, end: text.length }] },
    ]);
    assert.deepStrictEqual(resolve(text, { answers: [] }).result?.requests, []);
    assert.deepStrictEqual(resolve("give me a link if it works", {}).result?.requests, []);
  });

  it("rejects incidental word overlap and prior foreign refinements as ownership evidence", () => {
    const source =
      "Where could we optimize what I'm doing? Where could we maybe use existing software that's online and could improve our workflows? Same for stuff like my rules, my agent configuration, my everything I'm doing.";
    const anchor = "actually do online research on what other people are doing";
    const foreign =
      "thoroughly search online here how to manage not only rules but all the agent configuration.";
    const check = (text: string, ownerLine: string, delegated = false) => {
      const built = {
        ...input,
        items: [{ ...input.items[0]!, here: false, lines: [ownerLine, foreign] }],
        messages: [{ ...message, id: "m1", who: "user" as const, context: false, text }],
        labels: { ...input.labels, m1: message.id },
      };
      const request = {
        kind: "work" as const,
        messageId: message.id,
        lines: [{ start: 0, end: text.length }],
        match: { itemId: "open-item:sweep", relation: "refines" as const },
      };
      return checkRequestOwnership(
        built,
        {
          result: { ...empty, requests: [request] },
          errors: [],
          warnings: [],
          normalized: 0,
          deferred: 0,
        },
        new Map([["open-item:sweep", { lines: [ownerLine], delegated }]]),
      ).result?.requests[0]?.match;
    };
    assert.isNull(
      check(
        "Research thoroughly on what other people are doing and saying about the rules",
        anchor,
        true,
      ),
    );
    assert.isNotNull(check(anchor, anchor, true));
    assert.isNull(check(source, anchor));
    assert.isNull(check(source, "Track the next milestone"));
    assert.isNull(
      check(
        "Run the security review before a hardware release",
        "Review the agenda after the next release",
      ),
    );
    assert.isNotNull(
      check("Include rollback coverage in the installer report", "Check rollback coverage"),
    );
  });

  it("keeps unrelated work local, including an omitted task, without duplicating a turn question", () => {
    const audit =
      "look through everything in the agenda, like every concrete card and every UI and fix everything";
    const extra = "Deploy the result.";
    const text = audit + ". " + extra + " When is the new agenda?";
    const built: AgendaAssistantInput = {
      ...input,
      items: [
        {
          ...input.items[0]!,
          likely: true,
          lines: [
            "Do we have a proper UI for analyzing everything?",
            "I want a concrete value from the Codeguard UI.",
          ],
        },
      ],
      messages: [{ ...message, id: "m1", who: "user", context: false, text }],
      labels: { ...input.labels, m1: message.id },
    };
    const request = {
      kind: "work" as const,
      messageId: message.id,
      lines: [{ start: 0, end: audit.length }],
      match: { itemId: "open-item:sweep", relation: "refines" as const },
    };
    const result = { ...empty, requests: [request] };
    const answer = { result, errors: [], warnings: [], normalized: 0, deferred: 0 };
    const checked = checkRequestOwnership(built, answer);
    assert.deepStrictEqual(checked.result?.requests, [
      { ...request, match: null },
      {
        ...request,
        match: null,
        lines: [{ start: text.indexOf(extra), end: text.indexOf(extra) + extra.length }],
      },
    ]);
    assert.isNull(matchInputFor(built, pool, checked.result, { ...message, text }));
    assert.isNull(
      checkRequestOwnership(
        { ...built, pass: "turn" },
        {
          ...answer,
          result: {
            ...result,
            evidence: [{ itemId: request.match.itemId, lineId: 1, factRef: "job:deploy" }],
          },
        },
      ).result,
    );
    const related = {
      ...built,
      items: built.items.map((item) => ({
        ...item,
        lines: ["Audit each concrete Agenda card before release."],
      })),
    };
    assert.deepStrictEqual(checkRequestOwnership(related, answer).result?.requests[0], request);
    const handoff = { ...built, items: built.items.map((item) => ({ ...item, here: true })) };
    assert.deepStrictEqual(checkRequestOwnership(handoff, answer).result?.requests[0], request);
    const commands = "$catch-up continue and $doner";
    const local = {
      ...built,
      messages: built.messages.map((entry) => ({ ...entry, text: commands })),
      items: built.items.map((item) => ({ ...item, lines: ["$catch-up continue", "$doner"] })),
    };
    const repeated = [
      { start: 0, end: 18 },
      { start: 23, end: 29 },
    ].map((line) => ({
      ...request,
      lines: [line],
      match: { ...request.match, relation: "repeat" as const },
    }));
    const replay = { ...answer, result: { ...result, requests: repeated } };
    assert.deepStrictEqual(
      checkRequestOwnership(local, replay).result?.requests,
      repeated.map((entry) => ({ ...entry, match: null })),
    );
    assert.deepStrictEqual(
      checkRequestOwnership(
        { ...local, items: local.items.map((item) => ({ ...item, here: true })) },
        replay,
      ).result?.requests,
      repeated,
    );
  });

  it("does not route a distinct report to an item through broad repeat wording", () => {
    const built: AgendaAssistantInput = {
      ...input,
      pass: "turn",
      items: [
        {
          ...input.items[0]!,
          here: false,
          lines: ["Publish the deployment release after the browser check."],
        },
      ],
      messages: [
        {
          ...message,
          id: "m-report",
          who: "user",
          context: false,
          text: "The 123 test files still run before deployment.",
        },
      ],
      labels: { "m-report": "m-report", i1: "deployment" },
    };
    const request = {
      kind: "work" as const,
      messageId: "m-report",
      lines: [{ start: 0, end: built.messages[0]!.text.length }],
      match: { itemId: "deployment", relation: "repeat" as const },
    };
    const checked = checkRequestOwnership(built, {
      result: { ...empty, requests: [request] },
      errors: [],
      warnings: [],
      normalized: 0,
      deferred: 0,
    });
    assert.deepStrictEqual(checked.result?.requests, [{ ...request, match: null }]);
  });

  it("retains both quotes when a grouped match is rejected without dependent claims", () => {
    const built = { ...input, items: input.items.map((item) => ({ ...item, likely: true })) };
    const request = {
      kind: "work" as const,
      messageId: message.id,
      match: { itemId: "open-item:sweep", relation: "refines" as const },
      lines: [
        { start: 0, end: 30 },
        { start: 31, end: message.text.length },
      ],
    };
    const result = { ...empty, requests: [request] };
    const check = matchInputFor(built, pool, result, message, true)!;
    assert.equal(check.groupedTarget, request.match.itemId);
    const grouped = {
      ...check,
      lines: ["One"],
      candidates: [
        { id: "i1", thread: "Other", firstAt: message.at, state: "open", lines: ["One", "Two"] },
      ],
    };
    const pack = { version: "v", instructions: "Read.", outputFormat: "{}", examples: [] };
    assert.include(renderMatchCall(pack, grouped, true).user, "REQUEST CLAUSES");
    assert.include(renderMatchCall(pack, { ...grouped, lines: [] }, true).user, "i1.2");
    for (const bad of [
      { item: "i1.3", relation: "repeat" },
      { item: "i2", relation: "repeat" },
      { maybe: { item: "i1.3" } },
    ]) {
      assert.isFalse(confirmsCandidate(grouped, bad, result, built.labels, true));
    }
    const independent = { item: null, maybe: null, reason: "Separate verification" };
    assert.isTrue(confirmsCandidate(check, independent, result, built.labels));
    for (const bad of [null, { item: null }, { ...independent, maybe: { item: "i2" } }]) {
      assert.isFalse(confirmsCandidate(check, bad, result, built.labels));
    }
    assert.isFalse(
      confirmsCandidate(
        check,
        independent,
        {
          ...result,
          evidence: [{ itemId: request.match.itemId, lineId: 1, factRef: "job:archive" }],
        },
        built.labels,
      ),
    );
    assert.deepStrictEqual(
      applyMatch(built, result, message, independent, check.groupedTarget).result.requests,
      [{ ...request, match: null }],
    );
  });

  it("turns an unlinked new request into an ask on the item the step names, offering every open item", () => {
    const result = {
      ...empty,
      requests: [
        { match: null, kind: "work" as const, messageId: "msg", lines: [{ start: 0, end: 20 }] },
      ],
    };
    const matchInput = matchInputFor(input, pool, result, message);
    assert.strictEqual(matchInput?.items.length, 2);
    assert.deepStrictEqual(
      matchInput?.candidates.map((candidate) => candidate.id),
      ["i1"],
    );
    const applied = applyMatch(input, result, message, { item: "i1", relation: "repeat" });
    assert.deepStrictEqual(applied.result.requests[0]?.match, {
      itemId: "open-item:sweep",
      relation: "repeat",
    });
  });

  it("adds a message the pass left empty as an ask; a closed item is a reopen; none when null or unknown", () => {
    const closed = applyMatch(input, empty, message, { item: "c1", relation: "repeat" });
    assert.deepStrictEqual(closed.result.requests[0]?.match, {
      itemId: "open-item:closed",
      relation: "reopen",
    });
    assert.strictEqual(applyMatch(input, empty, message, { item: null }).result.requests.length, 0);
    assert.strictEqual(applyMatch(input, empty, message, { item: "i9" }).result.requests.length, 0);
  });

  it("makes no call when the pass already linked, or the message is a few words", () => {
    const linked = {
      ...empty,
      requests: [
        {
          match: { itemId: "open-item:sweep", relation: "repeat" as const },
          kind: "work" as const,
          messageId: "msg",
          lines: [],
        },
      ],
    };
    assert.strictEqual(
      matchInputFor({ ...input, items: [], closed: [], labels: {} }, [], empty, message),
      null,
    );
    assert.strictEqual(matchInputFor(input, pool, linked, message), null);
    assert.strictEqual(matchInputFor(input, pool, empty, { ...message, text: "ok go" }), null);
  });

  it("keeps a related item the step would not call the same as a suggestion, not a link", () => {
    const applied = applyMatch(input, empty, message, {
      item: null,
      maybe: { item: "i1", confidence: 0.6 },
    });
    assert.strictEqual(applied.result.requests.length, 0);
    assert.deepStrictEqual(applied.suggested, {
      messageId: "msg",
      itemId: "open-item:sweep",
      confidence: 0.6,
    });
    assert.strictEqual(
      applyMatch(input, empty, message, { item: null, maybe: { item: "i9" } }).suggested,
      null,
    );
  });
});

describe("Agenda assistant call order", () => {
  it("puts the pack and the open items in the system prompt and cuts a long agent message", () => {
    const call = renderCall(
      { version: "v", instructions: "Read.", outputFormat: "{}", examples: [] },
      {
        pass: "turn",
        items: [
          {
            id: "i1",
            quote: "fix it",
            lines: ["fix it"],
            asks: 1,
            state: "open",
            here: false,
            likely: false,
          },
        ],
        closed: [],
        thread: { title: "T", decisions: [], answers: [] },
        facts: [],
        messages: [
          {
            id: "m1",
            who: "agent",
            at: "2026-12-16T00:00:00Z",
            context: false,
            text: `${"a".repeat(1_200)}${"b".repeat(1_500)}${"c".repeat(800)}`,
          },
        ],
        labels: {},
      },
    );
    assert.include(
      call.system,
      '# The open items now\n\nOPEN ITEMS\ni1 · "fix it" · asks 1 · open\n',
    );
    assert.notInclude(call.user, "OPEN ITEMS\n");
    assert.include(call.user, `${"a".repeat(1_200)} … ${"c".repeat(800)}`);
    assert.notInclude(call.user, "bbb");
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
