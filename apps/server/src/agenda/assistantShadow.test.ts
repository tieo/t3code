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
const input: AgendaAssistantInput = {
  pass: "turn",
  items: [],
  closed: [],
  thread: { title: "Sidebar", decisions: [], answers: [] },
  facts: [],
  messages: [
    { id: "m1", who: "user", at: "2026-12-17T10:00:00Z", context: false, text: userText },
    { id: "m2", who: "agent", at: "2026-12-17T10:05:00Z", context: false, text: agentText },
  ],
  labels: { m1: "msg-user", m2: "msg-agent" },
};
const none: AgendaAssistantResult = {
  requests: [],
  drops: [],
  waives: [],
  answers: [],
  pending: [],
  done: [],
  evidence: [],
  outcome: null,
  ends: [],
  waits: [],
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
});
