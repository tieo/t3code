import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import type { AgendaAssistantInput, AgendaAssistantResult } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { applyShadow } from "./assistantShadow.ts";
import { installAgendaSchema } from "./Schema.ts";

// No request or card tables: the shadow is written from the assistant's own store alone.
const layer = Layer.mergeAll(SqlitePersistence.layerMemory, NodeCrypto.layer);

const userText = "please fix the sidebar and its scroll on mobile";
const agentText = "The sidebar fix is on main. Should I also ship the mobile part?";
const laterText = "Mobile part takes about 2 h once the release session has deployed.";
const input: AgendaAssistantInput = {
  pass: "turn",
  items: [],
  closed: [],
  thread: { title: "Sidebar", decisions: [], answers: [] },
  facts: [],
  messages: [
    { id: "m1", who: "user", at: "2026-12-17T10:00:00Z", context: false, text: userText },
    { id: "m2", who: "agent", at: "2026-12-17T10:05:00Z", context: false, text: agentText },
    { id: "m3", who: "agent", at: "2026-12-17T10:30:00Z", context: false, text: laterText },
  ],
  labels: { m1: "msg-user", m2: "msg-agent", m3: "msg-later" },
};
const none: AgendaAssistantResult = {
  requests: [],
  drops: [],
  waives: [],
  answers: [],
  pending: [],
  done: [],
  evidence: [],
  promises: [],
  findings: [],
  outcome: null,
  ends: [],
  waits: [],
  states: [],
  etas: [],
};

const setup = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* installAgendaSchema(sql);
  yield* sql`INSERT INTO agenda_assistant_shadow_items (item_id,origin,state,thread_id,asks,created_at)
    VALUES ('shadow:real','assistant','open','thread-a',1,'2026-12-15T00:00:00Z')`;
  yield* sql`INSERT INTO agenda_assistant_shadow_items (item_id,origin,state,thread_id,asks,created_at,closed_at,resolution)
    VALUES ('shadow:done','assistant','closed','thread-a',1,'2026-12-10T00:00:00Z','2026-12-12T00:00:00Z','done')`;
  return sql;
});
const apply = (result: Partial<AgendaAssistantResult>, at = "2026-12-17T10:06:00Z") =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    applyShadow(sql, {
      threadId: "thread-a",
      at,
      by: "assistant:test",
      input,
      result: { ...none, ...result },
    }),
  );

describe("Agenda assistant shadow", () => {
  it.effect("retains a decision without attaching it to an unrelated thread's request", () =>
    Effect.gen(function* () {
      const sql = yield* setup;
      yield* sql`UPDATE agenda_assistant_shadow_items SET thread_id='other',owner_thread_id='other' WHERE item_id='shadow:done'`;
      yield* sql`INSERT INTO agenda_assistant_shadow_items(item_id,origin,state,thread_id,owner_thread_id,created_at)
        VALUES ('assigned','assistant','open','other','thread-a','2026-12-15T00:00:00Z')`;
      yield* apply({
        pending: [
          { kind: "decide", messageId: "msg-agent", start: 0, end: 5, about: "shadow:done" },
          { kind: "act", messageId: "msg-agent", start: 10, end: 15, about: "shadow:real" },
          { kind: "decide", messageId: "msg-agent", start: 28, end: 63, about: "assigned" },
        ],
      });
      assert.deepStrictEqual(
        yield* sql`SELECT about_item_id AS ref FROM agenda_assistant_shadow_entries ORDER BY start_offset`,
        [{ ref: null }, { ref: "shadow:real" }, { ref: "assigned" }],
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("refuses a stale or redirected card reply before applying any sibling change", () =>
    Effect.gen(function* () {
      const sql = yield* setup;
      for (const field of ["answers", "done"] as const) {
        const decisionId = "info:" + field;
        yield* sql`INSERT INTO agenda_assistant_shadow_entries(entry_id,kind,thread_id,decision_state,message_id,created_at)
          VALUES (${decisionId},'decide','thread-a','open','card-prompt','2026-12-17T10:00:00Z')`;
        const reply = (source: string, target: string) => {
          const messageId = "message:info-answer:" + source;
          const row = { decisionId: target, messageId };
          return field === "answers"
            ? { answers: [{ ...row, start: 0, end: 3, verdict: "go" as const }] }
            : { done: [row] };
        };
        for (const bad of [reply("missing", decisionId), reply("missing", "missing")]) {
          const failure = yield* Effect.flip(
            apply({ ...bad, pending: [{ kind: "act", messageId: "msg-agent", start: 0, end: 5 }] }),
          );
          assert.equal(failure._tag, "InvalidCardAnswer");
        }
        assert.lengthOf(
          yield* sql`SELECT 1 FROM agenda_assistant_shadow_entries WHERE kind='act'`,
          0,
        );
        const valid = reply(decisionId, decisionId);
        yield* apply(valid);
        assert.deepStrictEqual(
          yield* sql`SELECT decision_state AS state FROM agenda_assistant_shadow_entries WHERE entry_id=${decisionId}`,
          [{ state: field === "answers" ? "answered" : "acted" }],
        );
        assert.equal((yield* Effect.flip(apply(valid)))._tag, "InvalidCardAnswer");
      }
    }).pipe(Effect.provide(layer)),
  );

  it.effect("keeps the work and requires new evidence for a withheld action across passes", () =>
    Effect.gen(function* () {
      const sql = yield* setup;
      const text = "3 yes you can. and do the refund flow for 2";
      const start = text.indexOf("do the refund");
      const messageId = "msg-user";
      const decisionId = "info:sign-in";
      yield* sql`INSERT INTO agenda_assistant_shadow_entries(entry_id,kind,thread_id,decision_state,message_id,created_at)
        VALUES (${decisionId},'act','thread-a','open','card-prompt','2026-12-17T10:00:00Z')`;
      const source = {
        ...input,
        messages: [{ id: "m1", who: "user", at: "2026-12-17T10:00:00Z", context: false, text }],
      } satisfies AgendaAssistantInput;
      const write = applyShadow(sql, {
        threadId: "thread-a",
        at: "2026-12-17T10:06:00Z",
        by: "assistant:test",
        input: { ...source, pass: "ask" },
        result: {
          ...none,
          requests: [
            {
              kind: "work",
              match: { itemId: "shadow:real", relation: "repeat" },
              messageId,
              lines: [{ start, end: text.length }],
            },
          ],
          answers: [{ decisionId, messageId, start: 0, end: 14, verdict: "go" }],
        },
      });
      yield* sql.withTransaction(write);
      yield* sql.withTransaction(write);
      yield* sql.withTransaction(
        applyShadow(sql, {
          threadId: "thread-a",
          at: "2026-12-17T10:07:00Z",
          by: "assistant:test",
          input: source,
          result: { ...none, done: [{ decisionId, messageId }] },
        }),
      );
      assert.deepStrictEqual(
        yield* sql`SELECT item_id AS id,start_offset AS start FROM agenda_assistant_shadow_asks WHERE message_id=${messageId}`,
        [{ id: "shadow:real", start }],
      );
      assert.deepStrictEqual(
        yield* sql`SELECT decision_state AS state,answer_message_id AS answer FROM agenda_assistant_shadow_entries WHERE entry_id=${decisionId}`,
        [{ state: "open", answer: null }],
      );
      yield* applyShadow(sql, {
        threadId: "thread-a",
        at: "2026-12-17T10:08:00Z",
        by: "assistant:test",
        input: {
          ...input,
          labels: { m1: "later-user" },
          messages: [
            {
              id: "m1",
              who: "user",
              at: "2026-12-17T10:08:00Z",
              context: false,
              text: "I approved the sign-in on my phone.",
            },
          ],
        },
        result: { ...none, done: [{ decisionId, messageId: "later-user" }] },
      });
      assert.deepStrictEqual(
        yield* sql`SELECT decision_state AS state FROM agenda_assistant_shadow_entries WHERE entry_id=${decisionId}`,
        [{ state: "acted" }],
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "holds ambiguous assent across passes and accepts a unique choice in the user's own words",
    () =>
      Effect.gen(function* () {
        const sql = yield* setup;
        const decisionId = "editor";
        yield* sql`INSERT INTO agenda_assistant_shadow_entries(entry_id,kind,thread_id,decision_state,message_id,created_at)
        VALUES (${decisionId},'decide','thread-a','open','prompt','2026-12-17T10:00:00Z')`;
        const answer = (messageId: string, text: string, option: string | null, other: string) =>
          applyShadow(sql, {
            threadId: "thread-a",
            at: "2026-12-17T10:08:00Z",
            by: "assistant:test",
            input: {
              ...input,
              pass: "ask",
              labels: { m1: messageId, d1: decisionId, d2: "layout" },
              messages: [
                { id: "m1", who: "user", at: "2026-12-17T10:07:00Z", context: false, text },
              ],
              thread: {
                ...input.thread,
                decisions: [
                  { id: "d1", quote: "Editor?", options: [{ id: "outline", label: "Outline" }] },
                  { id: "d2", quote: "Layout?", options: [{ id: "other", label: other }] },
                ],
              },
            },
            result: {
              ...none,
              answers: [
                { messageId, decisionId, start: 0, end: text.length, verdict: "go", option },
              ],
            },
          });
        yield* answer("ambiguous", "y go", null, "Compact");
        yield* answer("invented", "y go", "outline", "Compact");
        yield* answer("duplicate", "Outline", "outline", "Outline");
        yield* apply({ done: [{ decisionId, messageId: "ambiguous" }] });
        const state = sql`SELECT decision_state AS state,answer_option_id AS choice FROM agenda_assistant_shadow_entries WHERE entry_id=${decisionId}`;
        assert.deepStrictEqual(yield* state, [{ state: "open", choice: null }]);
        yield* answer("explicit", "Outline", "outline", "Compact");
        assert.deepStrictEqual(yield* state, [{ state: "answered", choice: "outline" }]);
      }).pipe(Effect.provide(layer)),
  );

  it.effect("writes a new request as a shadow item of the user's words", () =>
    Effect.gen(function* () {
      const sql = yield* setup;
      const request = {
        match: null,
        kind: "work" as const,
        messageId: "msg-user",
        lines: [
          { start: 7, end: 22 },
          { start: 27, end: 47 },
        ],
      };
      yield* apply({ requests: [request] });
      // Applied twice (a retried call): still one ask.
      yield* apply({ requests: [request] });
      assert.deepStrictEqual(
        yield* sql`SELECT item_id AS id, origin, state, asks FROM agenda_assistant_shadow_items
          WHERE item_id='shadow:msg-user:7'`,
        [{ id: "shadow:msg-user:7", origin: "assistant", state: "open", asks: 1 }],
      );
      assert.deepStrictEqual(
        (yield* sql<{
          readonly quote: string;
        }>`SELECT quote FROM agenda_assistant_shadow_lines ORDER BY line_id`).map(
          (line) => line.quote,
        ),
        ["fix the sidebar", "its scroll on mobile"],
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "keeps a second reading of a local refinement on one item and retains new clauses",
    () =>
      Effect.gen(function* () {
        const sql = yield* setup;
        const request = {
          kind: "work" as const,
          messageId: "msg-user",
          lines: [{ start: 7, end: 22 }],
        };
        yield* apply({
          requests: [{ ...request, match: { itemId: "shadow:real", relation: "refines" } }],
        });
        yield* apply({ requests: [{ ...request, match: null }] });
        yield* apply({
          requests: [
            { ...request, match: null, lines: [...request.lines, { start: 27, end: 47 }] },
          ],
        });
        assert.deepStrictEqual(
          yield* sql`SELECT item_id, asks FROM agenda_assistant_shadow_items WHERE state='open' ORDER BY item_id`,
          [
            { item_id: "shadow:msg-user:27", asks: 1 },
            { item_id: "shadow:real", asks: 2 },
          ],
        );
        assert.deepStrictEqual(
          yield* sql`SELECT quote FROM agenda_assistant_shadow_lines ORDER BY start_offset`,
          [{ quote: "fix the sidebar" }, { quote: "its scroll on mobile" }],
        );
      }).pipe(Effect.provide(layer)),
  );

  it.effect("keeps a longer clause and a different message with the same wording", () =>
    Effect.gen(function* () {
      const sql = yield* setup;
      const request = {
        kind: "work" as const,
        messageId: "msg-user",
        lines: [{ start: 7, end: 22 }],
      };
      yield* apply({
        requests: [{ ...request, match: { itemId: "shadow:real", relation: "refines" } }],
      });
      const second = { ...input.messages[0]!, id: "m4" };
      yield* applyShadow(sql, {
        threadId: "thread-a",
        at: "2026-12-17T10:06:01Z",
        by: "assistant:test",
        input: {
          ...input,
          messages: [...input.messages, second],
          labels: { ...input.labels, m4: "another" },
        },
        result: { ...none, requests: [{ ...request, match: null, messageId: "another" }] },
      });
      yield* apply({
        requests: [{ ...request, match: null, lines: [{ start: 7, end: 47 }] }],
      });
      assert.deepStrictEqual(
        yield* sql`SELECT item_id, quote FROM agenda_assistant_shadow_lines ORDER BY item_id, line_id`,
        [
          { item_id: "shadow:another:7", quote: "fix the sidebar" },
          { item_id: "shadow:real", quote: "fix the sidebar" },
          { item_id: "shadow:real", quote: "fix the sidebar and its scroll on mobile" },
        ],
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("extends an existing first request without splitting off its new clause", () =>
    Effect.gen(function* () {
      const sql = yield* setup;
      const request = {
        kind: "work" as const,
        match: null,
        messageId: "msg-user",
        lines: [{ start: 7, end: 22 }],
      };
      yield* apply({ requests: [request] });
      yield* apply({
        requests: [{ ...request, lines: [...request.lines, { start: 27, end: 47 }] }],
      });
      assert.deepStrictEqual(
        yield* sql`SELECT item_id, count(*) AS n FROM agenda_assistant_shadow_lines GROUP BY item_id`,
        [{ item_id: "shadow:msg-user:7", n: 2 }],
      );
    }).pipe(Effect.provide(layer)),
  );

  for (const matchedFirst of [true, false]) {
    it.effect(
      `stores an exact local refinement once in the same pass (matched first: ${matchedFirst})`,
      () =>
        Effect.gen(function* () {
          const sql = yield* setup;
          const request = {
            kind: "work" as const,
            messageId: "msg-user",
            lines: [{ start: 7, end: 22 }],
          };
          const pair = [
            { ...request, match: { itemId: "shadow:real", relation: "refines" as const } },
            { ...request, match: null },
          ];
          yield* apply({ requests: matchedFirst ? pair : pair.reverse() });
          assert.deepStrictEqual(
            yield* sql`SELECT item_id, asks FROM agenda_assistant_shadow_items WHERE state='open'`,
            [{ item_id: "shadow:real", asks: 2 }],
          );
        }).pipe(Effect.provide(layer)),
    );
  }

  it.effect("counts a repeat on a stored item, and a reopen writes a close miss", () =>
    Effect.gen(function* () {
      const sql = yield* setup;
      yield* apply({
        requests: [
          {
            match: { itemId: "shadow:real", relation: "repeat" },
            kind: "work",
            messageId: "msg-user",
            lines: [{ start: 7, end: 22 }],
          },
          {
            match: { itemId: "shadow:done", relation: "reopen" },
            kind: "work",
            messageId: "msg-user",
            lines: [{ start: 27, end: 47 }],
          },
        ],
      });
      assert.deepStrictEqual(
        yield* sql`SELECT item_id AS id, origin, state, asks, reopened_count AS reopened FROM agenda_assistant_shadow_items ORDER BY item_id`,
        [
          { id: "shadow:done", origin: "assistant", state: "open", asks: 2, reopened: 1 },
          { id: "shadow:real", origin: "assistant", state: "open", asks: 2, reopened: 0 },
        ],
      );
      assert.deepStrictEqual(
        yield* sql`SELECT start_offset AS start, end_offset AS end FROM agenda_assistant_shadow_asks WHERE relation='repeat'`,
        [{ start: 7, end: 22 }],
      );
      assert.deepStrictEqual(
        yield* sql`SELECT item_id AS id, reopened_by_message_id AS message FROM agenda_assistant_shadow_close_misses`,
        [{ id: "shadow:done", message: "msg-user" }],
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("writes nothing for an item the store does not hold", () =>
    Effect.gen(function* () {
      const sql = yield* setup;
      yield* apply({
        requests: [
          {
            match: { itemId: "open-item:gone", relation: "repeat" },
            kind: "work",
            messageId: "msg-user",
            lines: [{ start: 7, end: 22 }],
          },
        ],
        drops: [{ itemId: "open-item:gone", messageId: "msg-user", start: 0, end: 6 }],
      });
      assert.deepStrictEqual(yield* sql`SELECT item_id FROM agenda_assistant_shadow_asks`, []);
      assert.deepStrictEqual(
        yield* sql`SELECT item_id AS id FROM agenda_assistant_shadow_items ORDER BY item_id`,
        [{ id: "shadow:done" }, { id: "shadow:real" }],
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("holds an answer to his question as an entry until a later message ends it", () =>
    Effect.gen(function* () {
      const sql = yield* setup;
      yield* apply({
        outcome: {
          kind: "answer",
          messageId: "msg-agent",
          start: 0,
          end: 27,
          question: { messageId: "msg-user", start: 0, end: 22 },
        },
        pending: [{ kind: "decide", messageId: "msg-agent", start: 28, end: 63 }],
      });
      const entries = () =>
        sql`SELECT kind, quote, decision_state AS state FROM agenda_assistant_shadow_entries ORDER BY kind`;
      assert.deepStrictEqual(yield* entries(), [
        { kind: "answer", quote: "The sidebar fix is on main.", state: "open" },
        { kind: "decide", quote: "Should I also ship the mobile part?", state: "open" },
      ]);
      assert.deepStrictEqual(
        yield* sql`SELECT question_message_id AS id, question_start AS start, question_end AS "end",
            question_quote AS quote
          FROM agenda_assistant_shadow_entries WHERE kind='answer'`,
        [{ id: "msg-user", start: 0, end: 22, quote: "please fix the sidebar" }],
      );
      // A partial answer is kept, and the decision stays open for the rest.
      yield* apply({
        answers: [
          {
            decisionId: "shadow:msg-agent:28",
            messageId: "msg-user",
            start: 0,
            end: 6,
            verdict: "partial",
          },
        ],
      });
      assert.deepStrictEqual(
        yield* sql`SELECT decision_state AS state, answer_message_id AS "answerMessageId", ended_at AS "endedAt"
          FROM agenda_assistant_shadow_entries WHERE kind='decide'`,
        [{ state: "open", answerMessageId: "msg-user", endedAt: null }],
      );
      yield* apply({
        ends: [{ entryId: "shadow:msg-agent:0", why: "overtaken" }],
        answers: [
          {
            decisionId: "shadow:msg-agent:28",
            messageId: "msg-user",
            start: 0,
            end: 6,
            verdict: "go",
          },
        ],
      });
      assert.deepStrictEqual(
        (yield* entries()).map((entry) => entry.state),
        ["ended", "answered"],
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("keeps the worker assigned by Start when the asker reports a state and estimate", () =>
    Effect.gen(function* () {
      const sql = yield* setup;
      const owner = "thread:request:shadow:real";
      yield* sql`UPDATE agenda_assistant_shadow_items SET owner_thread_id='thread-a',
        work_state='in_progress' WHERE item_id='shadow:real'`;
      const report: Partial<AgendaAssistantResult> = {
        states: [{ itemId: "shadow:real", state: "needs_user", blockedOn: null }],
        etas: [
          {
            itemId: "shadow:real",
            at: "2026-12-17T12:30:00.000Z",
            messageId: "msg-later",
            start: laterText.indexOf("about 2 h"),
            end: laterText.indexOf("about 2 h") + 9,
          },
        ],
      };
      const read = sql`SELECT owner_thread_id AS owner, work_state AS state, eta_at AS eta
        FROM agenda_assistant_shadow_items WHERE item_id='shadow:real'`;
      yield* applyShadow(sql, {
        threadId: "deployment",
        at: "2026-12-17T10:29:00Z",
        by: "assistant:test",
        input,
        result: { ...none, ...report },
      });
      assert.deepStrictEqual(yield* read, [{ owner: "thread-a", state: "in_progress", eta: null }]);
      yield* sql`UPDATE agenda_assistant_shadow_items SET owner_thread_id=${owner} WHERE item_id='shadow:real'`;
      const waits = [
        { itemId: "shadow:real", on: "Restart trials", until: null, messageId: "msg-later" },
      ];
      const wait = sql`SELECT waiting_on AS reason FROM agenda_assistant_shadow_items WHERE item_id='shadow:real'`;
      yield* applyShadow(sql, {
        threadId: "unrelated",
        at: "2026-12-17T10:30:00Z",
        by: "assistant:test",
        input,
        result: { ...none, waits },
      });
      assert.deepStrictEqual(yield* wait, [{ reason: null }]);
      yield* apply({ waits });
      assert.deepStrictEqual(yield* wait, [{ reason: "Restart trials" }]);
      yield* apply(report);
      assert.deepStrictEqual(yield* read, [{ owner, state: "in_progress", eta: null }]);
      assert.isEmpty(yield* sql`SELECT * FROM agenda_assistant_shadow_eta_history`);
      yield* applyShadow(sql, {
        threadId: owner,
        at: "2026-12-17T10:31:00Z",
        by: "assistant:test",
        input,
        result: { ...none, ...report },
      });
      assert.deepStrictEqual(yield* read, [
        { owner, state: "needs_user", eta: "2026-12-17T12:30:00.000Z" },
      ]);
      assert.lengthOf(yield* sql`SELECT * FROM agenda_assistant_shadow_eta_history`, 1);
      yield* sql`INSERT INTO orchestration_v2_projection_threads
        (thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,deleted_at,payload_json)
        VALUES ('thread-a','project','Deleted','codex','full-access','default','2026-12-17T10:00:00Z','2026-12-17T10:32:00Z','2026-12-17T10:32:00Z','{}')`;
      assert.equal((yield* Effect.flip(apply({ waits })))._tag, "InvalidCardAnswer");
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "keeps what the owning session says of an item: state, on whom it waits, owner and estimate",
    () =>
      Effect.gen(function* () {
        const sql = yield* setup;
        const blocked = laterText.indexOf("once the release session has deployed");
        const estimate = laterText.indexOf("about 2 h");
        yield* apply(
          {
            states: [
              {
                itemId: "shadow:real",
                state: "blocked",
                blockedOn: {
                  kind: "session",
                  ref: null,
                  messageId: "msg-later",
                  start: blocked,
                  end: laterText.length - 1,
                },
              },
            ],
            etas: [
              {
                itemId: "shadow:real",
                at: "2026-12-17T12:30:00.000Z",
                messageId: "msg-later",
                start: estimate,
                end: estimate + 9,
              },
            ],
          },
          "2026-12-17T10:31:00Z",
        );
        assert.deepStrictEqual(
          yield* sql`SELECT work_state AS state, blocked_on_kind AS kind, blocked_on_label AS label,
            owner_thread_id AS owner, eta_at AS eta, eta_status AS status
          FROM agenda_assistant_shadow_items WHERE item_id='shadow:real'`,
          [
            {
              state: "blocked",
              kind: "session",
              label: "once the release session has deployed",
              owner: "thread-a",
              eta: "2026-12-17T12:30:00.000Z",
              status: "stated",
            },
          ],
        );
        // A new estimate replaces the old one; each change is kept with why.
        yield* apply(
          {
            states: [{ itemId: "shadow:real", state: "in_progress", blockedOn: null }],
            etas: [
              {
                itemId: "shadow:real",
                at: "2026-12-17T14:00:00.000Z",
                messageId: "msg-later",
                start: estimate,
                end: estimate + 9,
              },
            ],
          },
          "2026-12-17T13:00:00Z",
        );
        assert.deepStrictEqual(
          yield* sql`SELECT work_state AS state, blocked_on_kind AS kind, eta_since AS since, eta_at AS eta
          FROM agenda_assistant_shadow_items WHERE item_id='shadow:real'`,
          [
            {
              state: "in_progress",
              kind: null,
              since: "2026-12-17T12:30:00.000Z",
              eta: "2026-12-17T14:00:00.000Z",
            },
          ],
        );
        assert.deepStrictEqual(
          yield* sql`SELECT eta_at AS eta, status, why FROM agenda_assistant_shadow_eta_history
          WHERE item_id='shadow:real' ORDER BY at`,
          [
            { eta: "2026-12-17T12:30:00.000Z", status: "stated", why: "stated" },
            { eta: "2026-12-17T14:00:00.000Z", status: "stated", why: "stated" },
          ],
        );
        // An item the store does not hold gains nothing.
        yield* apply({
          states: [{ itemId: "open-item:gone", state: "in_progress", blockedOn: null }],
        });
        assert.strictEqual(
          (yield* sql`SELECT * FROM agenda_assistant_shadow_items WHERE item_id='open-item:gone'`)
            .length,
          0,
        );
      }).pipe(Effect.provide(layer)),
  );

  it.effect("keeps a user refinement of a promise open after agent claims on every line", () =>
    Effect.gen(function* () {
      const sql = yield* setup;
      const start = agentText.indexOf("ship the mobile part");
      const itemId = `shadow:msg-agent:${start}`;
      yield* apply({ promises: [{ messageId: "msg-agent", start, end: start + 20 }] });
      yield* apply({
        requests: [
          {
            kind: "work",
            messageId: "msg-user",
            lines: [{ start: 7, end: 22 }],
            match: { itemId, relation: "refines" },
          },
        ],
      });
      yield* apply({
        evidence: [1, 2].map((lineId) => ({
          itemId,
          lineId,
          messageId: "msg-later",
          start: 0,
          end: 11,
        })),
      });
      assert.deepStrictEqual(
        yield* sql`SELECT state, origin, source_message_id, asks FROM agenda_assistant_shadow_items WHERE item_id=${itemId}`,
        [{ state: "open", origin: "assistant", source_message_id: "msg-user", asks: 1 }],
      );
      assert.deepStrictEqual(
        yield* sql`SELECT source_message_id,status FROM agenda_assistant_shadow_lines WHERE item_id=${itemId} ORDER BY line_id`,
        [
          { source_message_id: "msg-agent", status: "claimed" },
          { source_message_id: "msg-user", status: "claimed" },
        ],
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "settles a promise by the agent's own done, never a request, and keeps unverified lines open",
    () =>
      Effect.gen(function* () {
        const sql = yield* setup;
        yield* sql`INSERT INTO agenda_assistant_shadow_lines(item_id,line_id,quote,source_thread_id,
            source_message_id,start_offset,end_offset,status,status_at,status_by)
          VALUES('shadow:real',1,'fix the sidebar','thread-a','msg-user',7,22,'open','2026-12-15T00:00:00Z','x')`;
        const ship = agentText.indexOf("ship the mobile part");
        yield* apply({ promises: [{ messageId: "msg-agent", start: ship, end: ship + 20 }] });
        // Restated in a retried call: still one promise.
        yield* apply({ promises: [{ messageId: "msg-agent", start: ship, end: ship + 20 }] });
        const promiseId = `shadow:msg-agent:${ship}`;
        const said = (verdict?: "unverified" | "failing" | "deferred") => ({
          lineId: 1,
          messageId: "msg-later",
          start: 0,
          end: 11,
          ...(verdict === undefined ? {} : { verdict }),
        });
        const lineOf = (itemId: string) =>
          sql<{ readonly status: string }>`SELECT status FROM agenda_assistant_shadow_lines
            WHERE item_id=${itemId}`;
        const itemOf = (itemId: string) =>
          sql<{ readonly state: string; readonly resolution: string | null }>`
            SELECT state, resolution FROM agenda_assistant_shadow_items WHERE item_id=${itemId}`;
        assert.deepStrictEqual(
          yield* sql`SELECT origin, state, owner_thread_id AS owner FROM agenda_assistant_shadow_items
            WHERE item_id=${promiseId}`,
          [{ origin: "promise", state: "open", owner: "thread-a" }],
        );
        assert.deepStrictEqual(yield* lineOf(promiseId), [{ status: "open" }]);

        yield* apply({ evidence: [{ itemId: promiseId, ...said("unverified") }] });
        assert.deepStrictEqual(yield* lineOf(promiseId), [{ status: "unverified" }]);
        assert.deepStrictEqual(yield* itemOf(promiseId), [{ state: "open", resolution: null }]);

        yield* apply({
          evidence: [
            { itemId: promiseId, ...said() },
            { itemId: "shadow:real", ...said() },
          ],
        });
        assert.deepStrictEqual(yield* itemOf(promiseId), [{ state: "closed", resolution: "done" }]);
        // What the user asked for stays until his own words settle it.
        assert.deepStrictEqual(yield* lineOf("shadow:real"), [{ status: "claimed" }]);
        assert.deepStrictEqual(yield* itemOf("shadow:real"), [{ state: "open", resolution: null }]);

        // A claimed line found failing later moves back; a line the user settled never does.
        yield* apply({ evidence: [{ itemId: "shadow:real", ...said("failing") }] });
        assert.deepStrictEqual(yield* lineOf("shadow:real"), [{ status: "failing" }]);
        yield* sql`UPDATE agenda_assistant_shadow_lines SET status='met' WHERE item_id='shadow:real'`;
        yield* apply({ evidence: [{ itemId: "shadow:real", ...said("deferred") }] });
        assert.deepStrictEqual(yield* lineOf("shadow:real"), [{ status: "met" }]);
      }).pipe(Effect.provide(layer)),
  );

  it.effect("holds a finding as an answer entry with no question, once per span", () =>
    Effect.gen(function* () {
      const sql = yield* setup;
      const start = agentText.indexOf("The sidebar fix is on main");
      const finding = { messageId: "msg-agent", start, end: start + 26 };
      yield* apply({ findings: [finding] });
      yield* apply({ findings: [finding] });
      assert.deepStrictEqual(
        yield* sql`SELECT kind, quote, question_message_id AS question, decision_state AS state
          FROM agenda_assistant_shadow_entries`,
        [{ kind: "answer", quote: "The sidebar fix is on main", question: null, state: "open" }],
      );
    }).pipe(Effect.provide(layer)),
  );
});
