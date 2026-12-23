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
    "a copied long quote in another thread repeats the owning item instead of duplicating it",
    () =>
      Effect.gen(function* () {
        const sql = yield* setup;
        const applyCopy = (result: Partial<AgendaAssistantResult>, at = "2026-12-17T11:00:00Z") =>
          Effect.flatMap(SqlClient.SqlClient, (sql) =>
            applyShadow(sql, {
              threadId: "thread-b",
              at,
              by: "assistant:test",
              input: {
                ...input,
                messages: [
                  {
                    id: "m9",
                    who: "user",
                    at: "2026-12-17T10:00:00Z",
                    context: false,
                    text: userText,
                  },
                ],
                labels: { m9: "msg-copy" },
              },
              result: { ...none, ...result },
            }),
          );
        // The owner's own words first, as a whole-sentence span.
        yield* apply({
          requests: [
            {
              match: null,
              kind: "work" as const,
              messageId: "msg-user",
              lines: [{ start: 0, end: 47 }],
            },
          ],
        });
        // The same copied words in another thread: no second item, one line, a repeat ask.
        yield* applyCopy({
          requests: [
            {
              match: null,
              kind: "work" as const,
              messageId: "msg-copy",
              lines: [{ start: 0, end: 47 }],
            },
          ],
        });
        assert.deepStrictEqual(
          yield* sql`SELECT item_id AS id, asks FROM agenda_assistant_shadow_items ORDER BY item_id`,
          [
            { id: "shadow:done", asks: 1 },
            { id: "shadow:msg-user:0", asks: 2 },
            { id: "shadow:real", asks: 1 },
          ],
        );
        assert.deepStrictEqual(
          yield* sql`SELECT source_message_id AS message, quote FROM agenda_assistant_shadow_lines ORDER BY line_id`,
          [{ message: "msg-user", quote: userText }],
        );
        // A short identical quote is not proof of a copy: it still gets its own item.
        yield* applyCopy({
          requests: [
            {
              match: null,
              kind: "work" as const,
              messageId: "msg-copy",
              lines: [{ start: 7, end: 22 }],
            },
          ],
        });
        assert.deepStrictEqual(
          yield* sql`SELECT item_id AS id FROM agenda_assistant_shadow_items WHERE item_id='shadow:msg-copy:7'`,
          [{ id: "shadow:msg-copy:7" }],
        );
      }).pipe(Effect.provide(layer)),
  );

  it.effect("schema install merges a copied long quote onto the earliest owning item, once", () =>
    Effect.gen(function* () {
      const sql = yield* setup;
      yield* sql`INSERT INTO agenda_assistant_shadow_items (item_id,origin,state,thread_id,source_message_id,asks,created_at)
        VALUES ('shadow:msg-user:0','assistant','open','thread-a','msg-user',1,'2026-12-17T10:00:00Z'),
               ('shadow:msg-copy:0','assistant','open','thread-b','msg-copy',1,'2026-12-17T11:00:00Z')`;
      yield* sql`INSERT INTO agenda_assistant_shadow_lines (item_id,line_id,quote,source_thread_id,source_message_id,start_offset,end_offset,status,status_at,status_by)
        VALUES ('shadow:msg-user:0',1,${userText},'thread-a','msg-user',0,47,'open','2026-12-17T10:00:00Z','assistant:test'),
               ('shadow:msg-copy:0',1,${userText},'thread-b','msg-copy',0,47,'open','2026-12-17T11:00:00Z','assistant:test')`;
      yield* sql`INSERT INTO agenda_assistant_shadow_asks (item_id,thread_id,message_id,start_offset,at,relation,matched_by)
        VALUES ('shadow:msg-copy:0','thread-b','msg-copy',0,'2026-12-17T11:00:00Z','first','assistant:test')`;
      yield* sql`INSERT INTO agenda_assistant_shadow_evidence (item_id,line_id,kind,ref,by,at)
        VALUES ('shadow:msg-copy:0',1,'statement','msg-copy:0-47','assistant:test','2026-12-17T11:05:00Z')`;
      yield* installAgendaSchema(sql);
      yield* installAgendaSchema(sql);
      assert.deepStrictEqual(
        yield* sql`SELECT item_id AS id,state,resolution,asks FROM agenda_assistant_shadow_items
          WHERE item_id IN ('shadow:msg-copy:0','shadow:msg-user:0') ORDER BY item_id`,
        [
          { id: "shadow:msg-copy:0", state: "closed", resolution: "dropped", asks: 0 },
          { id: "shadow:msg-user:0", state: "open", resolution: null, asks: 2 },
        ],
      );
      assert.deepStrictEqual(
        yield* sql`SELECT item_id AS id,source_message_id AS message FROM agenda_assistant_shadow_lines ORDER BY item_id,line_id`,
        [{ id: "shadow:msg-user:0", message: "msg-user" }],
      );
      assert.deepStrictEqual(
        yield* sql`SELECT item_id AS id,line_id AS line FROM agenda_assistant_shadow_evidence`,
        [{ id: "shadow:msg-user:0", line: 1 }],
      );
      assert.deepStrictEqual(
        yield* sql`SELECT item_id AS id,message_id AS message FROM agenda_assistant_shadow_asks ORDER BY message_id`,
        [{ id: "shadow:msg-user:0", message: "msg-copy" }],
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "a repeat ask adds no line another open item already owns, identical or overlapping",
    () =>
      Effect.gen(function* () {
        const sql = yield* setup;
        yield* sql`INSERT INTO agenda_assistant_shadow_lines (item_id,line_id,quote,source_thread_id,source_message_id,
            start_offset,end_offset,status,status_at,status_by)
          VALUES ('shadow:real',1,'please fix the sidebar','thread-a','msg-user',0,22,'open','2026-12-17T09:00:00Z','assistant:test')`;
        // Another open item owns the whole sentence of msg-user.
        yield* sql`INSERT INTO agenda_assistant_shadow_items (item_id,origin,state,thread_id,source_message_id,created_at)
        VALUES ('shadow:other:0','assistant','open','thread-a','msg-user','2026-12-17T09:00:00Z')`;
        yield* sql`INSERT INTO agenda_assistant_shadow_lines (item_id,line_id,quote,source_thread_id,source_message_id,
          start_offset,end_offset,status,status_at,status_by)
        VALUES ('shadow:other:0',1,${userText},'thread-a','msg-user',0,47,'open','2026-12-17T09:00:00Z','assistant:test')`;
        // A repeat on shadow:real quoting the same span, then a sub-span of it: neither lands.
        yield* apply({
          requests: [
            {
              match: { itemId: "shadow:real", relation: "refines" as const },
              kind: "work" as const,
              messageId: "msg-user",
              lines: [
                { start: 0, end: 47 },
                { start: 7, end: 22 },
                { start: 27, end: 47 },
              ],
            },
          ],
        });
        assert.deepStrictEqual(
          yield* sql`SELECT line_id AS id FROM agenda_assistant_shadow_lines WHERE item_id='shadow:real' ORDER BY line_id`,
          [{ id: 1 }],
        );
      }).pipe(Effect.provide(layer)),
  );

  it.effect("schema install drops a stored line overlapping the earliest item's spans", () =>
    Effect.gen(function* () {
      const sql = yield* setup;
      yield* sql`INSERT INTO agenda_assistant_shadow_items (item_id,origin,state,thread_id,source_message_id,asks,created_at)
        VALUES ('shadow:msg-user:0','assistant','open','thread-a','msg-user',1,'2026-12-17T10:00:00Z'),
               ('shadow:msg-copy:0','assistant','open','thread-b','msg-copy',1,'2026-12-17T11:00:00Z')`;
      yield* sql`INSERT INTO agenda_assistant_shadow_lines (item_id,line_id,quote,source_thread_id,source_message_id,start_offset,end_offset,status,status_at,status_by)
        VALUES ('shadow:msg-user:0',1,'please fix the sidebar','thread-a','msg-user',0,22,'open','2026-12-17T10:00:00Z','assistant:test'),
               ('shadow:msg-user:0',2,'its scroll on mobile','thread-a','msg-user',27,47,'open','2026-12-17T10:00:00Z','assistant:test'),
               ('shadow:msg-copy:0',1,'please fix the sidebar and its scroll on mobile','thread-b','msg-user',0,47,'open','2026-12-17T11:00:00Z','assistant:test')`;
      yield* sql`INSERT INTO agenda_assistant_shadow_asks (item_id,thread_id,message_id,start_offset,at,relation,matched_by)
        VALUES ('shadow:msg-copy:0','thread-b','msg-user',0,'2026-12-17T11:00:00Z','first','assistant:test')`;
      yield* sql`INSERT INTO agenda_assistant_shadow_evidence (item_id,line_id,kind,ref,by,at)
        VALUES ('shadow:msg-copy:0',1,'statement','msg-user:0-47','assistant:test','2026-12-17T11:05:00Z')`;
      yield* installAgendaSchema(sql);
      yield* installAgendaSchema(sql);
      assert.deepStrictEqual(
        yield* sql`SELECT item_id AS id,state,resolution,asks FROM agenda_assistant_shadow_items
          WHERE item_id IN ('shadow:msg-copy:0','shadow:msg-user:0') ORDER BY item_id`,
        [
          { id: "shadow:msg-copy:0", state: "closed", resolution: "dropped", asks: 0 },
          { id: "shadow:msg-user:0", state: "open", resolution: null, asks: 2 },
        ],
      );
      assert.deepStrictEqual(
        yield* sql`SELECT item_id AS id,line_id AS line FROM agenda_assistant_shadow_evidence`,
        [{ id: "shadow:msg-user:0", line: 1 }],
      );
    }).pipe(Effect.provide(layer)),
  );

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

  it.effect("writes no evidence for a line the item does not hold", () =>
    Effect.gen(function* () {
      const sql = yield* setup;
      yield* sql`INSERT INTO agenda_assistant_shadow_lines(item_id,line_id,quote,source_thread_id,
          source_message_id,start_offset,end_offset,status,status_at,status_by)
        VALUES('shadow:real',1,'fix the sidebar','thread-a','msg-user',7,22,'open','2026-12-15T00:00:00Z','x')`;
      yield* apply({
        evidence: [
          { itemId: "shadow:real", lineId: 99, messageId: "msg-later", start: 0, end: 11 },
          { itemId: "shadow:real", lineId: 1, messageId: "msg-later", start: 0, end: 11 },
        ],
      });
      assert.deepStrictEqual(
        yield* sql`SELECT line_id AS line FROM agenda_assistant_shadow_evidence`,
        [{ line: 1 }],
      );
      assert.deepStrictEqual(
        yield* sql`SELECT status FROM agenda_assistant_shadow_lines WHERE item_id='shadow:real'`,
        [{ status: "claimed" }],
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("schema install drops evidence pointing at a missing line", () =>
    Effect.gen(function* () {
      const sql = yield* setup;
      yield* sql`INSERT INTO agenda_assistant_shadow_lines(item_id,line_id,quote,source_thread_id,
          source_message_id,start_offset,end_offset,status,status_at,status_by)
        VALUES('shadow:real',1,'fix the sidebar','thread-a','msg-user',7,22,'open','2026-12-15T00:00:00Z','x')`;
      yield* sql`INSERT INTO agenda_assistant_shadow_evidence (item_id,line_id,kind,ref,by,at)
        VALUES ('shadow:real',1,'statement','msg-later:0-11','assistant:test','2026-12-17T10:05:00Z'),
               ('shadow:real',48,'statement','msg-later:0-11','assistant:test','2026-12-17T10:05:00Z')`;
      yield* installAgendaSchema(sql);
      yield* installAgendaSchema(sql);
      assert.deepStrictEqual(
        yield* sql`SELECT line_id AS line FROM agenda_assistant_shadow_evidence`,
        [{ line: 1 }],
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
          "2026-12-17T11:00:00Z",
        );
        assert.deepStrictEqual(
          yield* sql`SELECT work_state AS state, blocked_on_kind AS kind, eta_at AS eta
          FROM agenda_assistant_shadow_items WHERE item_id='shadow:real'`,
          [{ state: "in_progress", kind: null, eta: "2026-12-17T14:00:00.000Z" }],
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
