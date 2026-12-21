import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { dueEtaAsks, markEtaAsked, markOverdue } from "./assistantEta.ts";
import { installAgendaSchema } from "./Schema.ts";

const layer = Layer.mergeAll(SqlitePersistence.layerMemory, NodeCrypto.layer);

const item = (
  id: string,
  fields: {
    readonly workState: string | null;
    readonly etaAt?: string;
    readonly etaStatus?: string;
    readonly state?: string;
    readonly askedAt?: string;
  },
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO agenda_assistant_shadow_items (item_id,origin,state,thread_id,asks,created_at,
        work_state,owner_thread_id,eta_at,eta_status,eta_asked_at)
      VALUES (${id},'assistant',${fields.state ?? "open"},'thread-asker',1,'2026-12-17T08:00:00Z',
        ${fields.workState},'thread-owner',${fields.etaAt ?? null},${fields.etaStatus ?? "none"},${fields.askedAt ?? null})`;
    yield* sql`INSERT INTO agenda_assistant_shadow_lines (item_id,line_id,quote,source_thread_id,status,status_at,status_by)
      VALUES (${id},1,${`do ${id}`},'thread-asker','open','2026-12-17T08:00:00Z','test')`;
  });

describe("Agenda assistant estimates", () => {
  it.effect("marks an estimate that passed without the item done as overdue since then", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* installAgendaSchema(sql);
      yield* item("late", {
        workState: "in_progress",
        etaAt: "2026-12-17T10:00:00.000Z",
        etaStatus: "stated",
      });
      yield* item("ahead", {
        workState: "in_progress",
        etaAt: "2026-12-17T20:00:00.000Z",
        etaStatus: "stated",
      });
      yield* item("closed", {
        workState: "in_progress",
        etaAt: "2026-12-17T09:00:00.000Z",
        etaStatus: "stated",
        state: "closed",
      });
      yield* markOverdue(sql, "2026-12-17T12:00:00.000Z");
      yield* markOverdue(sql, "2026-12-17T12:05:00.000Z");
      assert.deepStrictEqual(
        yield* sql`SELECT item_id AS id, eta_status AS status, eta_since AS since
          FROM agenda_assistant_shadow_items ORDER BY item_id`,
        [
          { id: "ahead", status: "stated", since: null },
          { id: "closed", status: "stated", since: null },
          { id: "late", status: "overdue", since: "2026-12-17T10:00:00.000Z" },
        ],
      );
      // Once per change: the second sweep adds nothing.
      assert.deepStrictEqual(
        yield* sql`SELECT item_id AS id, why FROM agenda_assistant_shadow_eta_history`,
        [{ id: "late", why: "overdue" }],
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "asks the owning thread for an estimate at most every 6 hours, only while in progress",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* installAgendaSchema(sql);
        yield* item("none", { workState: "in_progress" });
        yield* item("overdue", {
          workState: "in_progress",
          etaAt: "2026-12-17T09:00:00Z",
          etaStatus: "overdue",
        });
        yield* item("stated", {
          workState: "in_progress",
          etaAt: "2026-12-17T20:00:00Z",
          etaStatus: "stated",
        });
        yield* item("blocked", { workState: "blocked" });
        yield* item("needs-user", { workState: "needs_user" });
        yield* item("recent", { workState: "in_progress", askedAt: "2026-12-17T12:00:00.000Z" });
        for (const id of ["claimed", "waiting", "future", "unrelated"]) {
          yield* item(id, { workState: "in_progress" });
        }
        yield* sql`UPDATE agenda_assistant_shadow_items SET waiting_on='owner' WHERE item_id='waiting'`;
        yield* sql`UPDATE agenda_assistant_shadow_items SET wait_until='2026-12-18T00:00:00Z' WHERE item_id='future'`;
        yield* sql`UPDATE agenda_assistant_shadow_lines SET status='claimed' WHERE item_id IN ('claimed','none')`;
        yield* sql`INSERT INTO agenda_assistant_shadow_lines (item_id,line_id,quote,source_thread_id,status,status_at,status_by)
          VALUES ('none',2,'remaining task','thread-owner','open','2026-12-17T09:00:00Z','test')`;
        yield* sql`UPDATE agenda_assistant_shadow_lines SET source_thread_id='third-party' WHERE item_id='unrelated'`;
        const due = yield* dueEtaAsks(sql, "2026-12-17T12:00:00.000Z");
        assert.deepStrictEqual(
          due.map((ask) => [ask.itemId, ask.ownerThreadId, ask.quote]),
          [
            ["none", "thread-owner", "remaining task"],
            ["overdue", "thread-owner", "do overdue"],
          ],
        );
        assert.deepStrictEqual(yield* dueEtaAsks(sql, "2026-12-17T12:01:00.000Z"), due);
        for (const ask of due) {
          yield* markEtaAsked(sql, ask, "2026-12-17T12:00:00.000Z");
          yield* markEtaAsked(sql, ask, "2026-12-17T12:05:00.000Z");
        }
        assert.deepStrictEqual(yield* dueEtaAsks(sql, "2026-12-17T17:59:00.000Z"), []);
        assert.deepStrictEqual(
          (yield* dueEtaAsks(sql, "2026-12-17T18:00:00.000Z")).map((ask) => ask.itemId),
          ["none", "overdue", "recent"],
        );
        // Asking keeps an overdue item overdue; one without any estimate shows that it was asked.
        assert.deepStrictEqual(
          yield* sql`SELECT item_id AS id, eta_status AS status FROM agenda_assistant_shadow_items
          WHERE item_id IN ('none','overdue') ORDER BY item_id`,
          [
            { id: "none", status: "asked" },
            { id: "overdue", status: "overdue" },
          ],
        );
      }).pipe(Effect.provide(layer)),
  );
});
