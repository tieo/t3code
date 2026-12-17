import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import { MessageId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { assistantAgendaRows } from "./assistantAgenda.ts";
import { installAgendaSchema } from "./Schema.ts";

const layer = Layer.mergeAll(SqlitePersistence.layerMemory, NodeCrypto.layer);
const now = "2026-12-17T20:00:00.000Z";

const thread = (id: string, visited: string | null = null) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (
      sql,
    ) => sql`INSERT INTO orchestration_v2_projection_threads (thread_id,project_id,title,default_provider,
      runtime_mode,interaction_mode,created_at,updated_at,payload_json)
      VALUES (${id},'project-a',${`Thread ${id}`},'codex','full-access','default','2026-12-17T00:00:00.000Z',
        '2026-12-17T00:00:00.000Z',${JSON.stringify(visited === null ? {} : { lastVisitedAt: visited })})`,
  );

const request = (
  id: string,
  fields: {
    readonly workState?: string;
    readonly blockedKind?: string;
    readonly etaAt?: string;
    readonly etaStatus?: string;
    readonly lastAskAt?: string;
    readonly asks?: number;
  },
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO agenda_assistant_shadow_items (item_id,origin,state,thread_id,source_message_id,asks,
        last_ask_at,lines_moved_at,created_at,work_state,blocked_on_kind,blocked_on_label,owner_thread_id,eta_at,eta_status)
      VALUES (${id},'assistant','open','thread-a',${`m-${id}`},${fields.asks ?? 1},${fields.lastAskAt ?? "2026-12-17T10:00:00.000Z"},
        '2026-12-17T19:00:00.000Z','2026-12-17T09:00:00.000Z',${fields.workState ?? null},${fields.blockedKind ?? null},
        ${fields.blockedKind === undefined ? null : `the ${fields.blockedKind}`},'thread-b',${fields.etaAt ?? null},
        ${fields.etaStatus ?? "none"})`;
    yield* sql`INSERT INTO agenda_assistant_shadow_lines (item_id,line_id,quote,source_thread_id,source_message_id,
        start_offset,end_offset,status,status_at,status_by)
      VALUES (${id},1,${`do ${id}`},'thread-a',${`m-${id}`},0,5,'open','2026-12-17T10:00:00.000Z','test')`;
    for (let index = 0; index < (fields.asks ?? 1); index++) {
      yield* sql`INSERT INTO agenda_assistant_shadow_asks (item_id,thread_id,message_id,start_offset,at,relation,matched_by)
        VALUES (${id},'thread-a',${`m-${id}-${index}`},0,${`2026-12-17T1${index}:00:00.000Z`},'repeat','test')`;
    }
  });

const entry = (
  id: string,
  kind: string,
  threadId: string,
  createdAt: string,
  optionsJson: string | null = null,
) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (
      sql,
    ) => sql`INSERT INTO agenda_assistant_shadow_entries (entry_id,kind,thread_id,message_id,start_offset,end_offset,
        quote,options_json,question_message_id,decision_state,created_at)
      VALUES (${id},${kind},${threadId},${`m-${id}`},0,10,${`text ${id}`},${optionsJson},
        ${kind === "answer" ? "m-question" : null},'open',${createdAt})`,
  );

describe("Agenda from the assistant's store", () => {
  it.effect("puts each row in its section, ordered within it as the user decided", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* installAgendaSchema(sql);
      yield* thread("thread-a");
      yield* thread("thread-b");
      yield* thread("thread-seen", "2026-12-17T18:00:00.000Z");
      yield* request("working", {
        workState: "in_progress",
        etaAt: "2026-12-17T22:00:00.000Z",
        etaStatus: "stated",
      });
      yield* request("late", {
        workState: "in_progress",
        etaAt: "2026-12-17T19:30:00.000Z",
        etaStatus: "stated",
      });
      yield* request("asked-thrice", { workState: "in_progress", asks: 3 });
      yield* request("on-session", { workState: "blocked", blockedKind: "session" });
      yield* request("on-user", { workState: "blocked", blockedKind: "user" });
      yield* request("question-for-him", { workState: "needs_user" });
      yield* request("fresh", {});
      const options = JSON.stringify([
        {
          id: "m-pick:0",
          start: 0,
          end: 4,
          label: "A: x",
          href: "/srv/a.html",
          recommended: { certainty: 80 },
        },
      ]);
      yield* entry("pick", "decide", "thread-a", "2026-12-17T11:00:00.000Z", options);
      yield* entry("step", "act", "thread-a", "2026-12-17T12:00:00.000Z");
      yield* entry("old-answer", "answer", "thread-a", "2026-12-17T13:00:00.000Z");
      yield* entry("new-answer", "answer", "thread-a", "2026-12-17T14:00:00.000Z");
      yield* entry("seen-answer", "answer", "thread-seen", "2026-12-17T15:00:00.000Z");

      const rows = yield* assistantAgendaRows(sql, now);
      const bySection = (section: string) =>
        rows
          .filter((row) => row.section === section)
          .sort(
            (a, b) =>
              (a.priority ?? 0) - (b.priority ?? 0) ||
              b.at.localeCompare(a.at) ||
              a.id.localeCompare(b.id),
          )
          .map((row) => row.id);
      assert.deepStrictEqual(bySection("needs_you"), [
        "pick",
        "step",
        "on-user",
        "question-for-him",
      ]);
      assert.deepStrictEqual(bySection("in_the_works"), [
        "late",
        "asked-thrice",
        "fresh",
        "working",
      ]);
      assert.deepStrictEqual(bySection("blocked"), ["on-session"]);
      // Newest first, and an answer he saw by opening its thread is gone.
      assert.deepStrictEqual(bySection("answers"), ["new-answer", "old-answer"]);

      const late = rows.find((row) => row.id === "late");
      assert.deepStrictEqual(late?.etaState?.status, "overdue");
      assert.deepStrictEqual(late?.etaState?.since, "2026-12-17T19:30:00.000Z");
      assert.strictEqual(rows.find((row) => row.id === "asked-thrice")?.asks?.length, 3);
      assert.deepStrictEqual(rows.find((row) => row.id === "pick")?.decisionOptions, [
        {
          id: "m-pick:0",
          label: "A: x",
          recommended: { certainty: 80 },
          mock: {
            href: "/srv/a.html",
            quote: {
              threadId: ThreadId.make("thread-a"),
              messageId: MessageId.make("m-pick"),
              start: 0,
              end: 4,
            },
          },
        },
      ]);
      assert.deepStrictEqual(rows.find((row) => row.id === "new-answer")?.answer?.message, {
        threadId: ThreadId.make("thread-a"),
        messageId: MessageId.make("m-new-answer"),
        start: 0,
        end: 10,
      });
    }).pipe(Effect.provide(layer)),
  );

  it.effect("a decide row carries the pages its run showed, in run order, as its visuals", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* installAgendaSchema(sql);
      yield* thread("thread-a");
      yield* sql`INSERT INTO orchestration_v2_projection_messages (message_id,thread_id,run_id,role,streaming,created_at,updated_at,payload_json)
        VALUES ('m-pick','thread-a','run-1','assistant',0,'2026-12-17T10:00:00.000Z','2026-12-17T10:00:00.000Z','{}')`;
      for (const [id, run, ordinal, attachment, title, height] of [
        ["t2", "run-1", 2, "att-2", "Light", 400],
        ["t1", "run-1", 1, "att-1", "Dark", 500],
        ["t3", "run-2", 1, "att-3", "Other run", 300],
        ["t4", "run-1", 3, null, null, null],
      ] as const) {
        yield* sql`INSERT INTO agenda_visual_events (turn_item_id,thread_id,run_id,ordinal,sequence,decision,attachment_id,title,height)
          VALUES (${id},'thread-a',${run},${ordinal},1,NULL,${attachment},${title},${height})`;
      }
      yield* entry("pick", "decide", "thread-a", "2026-12-17T11:00:00.000Z", "[]");
      yield* entry("lone", "decide", "thread-a", "2026-12-17T12:00:00.000Z", "[]");
      const rows = yield* assistantAgendaRows(sql, now);
      assert.deepStrictEqual(rows.find((row) => row.id === "pick")?.visuals, [
        { attachmentId: "att-1", title: "Dark", height: 500 },
        { attachmentId: "att-2", title: "Light", height: 400 },
      ]);
      assert.deepStrictEqual(rows.find((row) => row.id === "lone")?.visuals, []);
    }).pipe(Effect.provide(layer)),
  );
});
