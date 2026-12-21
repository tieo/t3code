import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import { MessageId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import {
  answeredDecisions,
  assistantAgendaRows,
  dismissAnswer,
  setActionDone,
} from "./assistantAgenda.ts";
import { installAssistantChanges } from "./Changes.ts";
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
  it.effect("uses the human source for an adopted promise without renumbering evidence", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* installAgendaSchema(sql);
      yield* thread("thread-a");
      yield* request("adopted", {});
      yield* sql`UPDATE agenda_assistant_shadow_lines SET quote='agent promise',source_message_id='agent' WHERE item_id='adopted'`;
      yield* sql`INSERT INTO agenda_assistant_shadow_lines (item_id,line_id,quote,source_thread_id,source_message_id,start_offset,end_offset,status,status_at,status_by)
        VALUES ('adopted',2,'user requirement','thread-a','m-adopted',0,16,'open',${now},'test')`;
      const row = (yield* assistantAgendaRows(sql, now)).find((r) => r.id === "adopted");
      assert.equal(row?.text, "user requirement");
      assert.deepEqual(
        row?.lines?.map((l) => l.id),
        [1, 2],
      );
      yield* sql`UPDATE agenda_assistant_shadow_items SET origin='promise', source_message_id='agent' WHERE item_id='adopted'`;
      yield* sql`UPDATE agenda_assistant_shadow_asks SET message_id='m-adopted',relation='refines' WHERE item_id='adopted'`;
      const legacy = (yield* assistantAgendaRows(sql, now)).find((r) => r.id === "adopted");
      assert.equal(legacy?.text, "user requirement");
      assert.equal(legacy?.messageId, "m-adopted");
      assert.equal(legacy?.origin, "asked");
    }).pipe(Effect.provide(layer)),
  );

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
        "shadow:m-pick",
        "act:step",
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
      assert.strictEqual(late?.etaState?.at, null);
      yield* sql`UPDATE agenda_assistant_shadow_items SET eta_since=eta_at,eta_status='overdue' WHERE item_id='late'`;
      const expired = (yield* assistantAgendaRows(sql, now)).find((row) => row.id === "late");
      assert.deepStrictEqual(expired?.etaState, late?.etaState);
      yield* sql`UPDATE agenda_assistant_shadow_items SET eta_at='2026-12-17T22:00:00.000Z',eta_status='stated' WHERE item_id='late'`;
      const revised = (yield* assistantAgendaRows(sql, now)).find((row) => row.id === "late");
      assert.deepStrictEqual(revised?.etaState, {
        status: "overdue",
        since: "2026-12-17T19:30:00.000Z",
        quote: null,
        at: "2026-12-17T22:00:00.000Z",
      });
      assert.strictEqual(rows.find((row) => row.id === "asked-thrice")?.asks?.length, 3);
      assert.deepStrictEqual(
        rows.find((row) => row.id === "shadow:m-pick")?.decisionQuestions?.[0]?.options,
        [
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
        ],
      );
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
      assert.deepStrictEqual(rows.find((row) => row.id === "shadow:m-pick")?.visuals, [
        { attachmentId: "att-1", title: "Dark", height: 500 },
        { attachmentId: "att-2", title: "Light", height: 400 },
      ]);
      assert.deepStrictEqual(rows.find((row) => row.id === "shadow:m-lone")?.visuals, []);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("keeps delegate findings until the parent observes the exact result", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* installAgendaSchema(sql);
      yield* sql`INSERT INTO orchestration_v2_projection_runs
        (run_id,thread_id,ordinal,provider,status,requested_at,completed_at,payload_json)
        VALUES ('parent-run','parent',1,'codex','completed',${now},${now},'{}')`;
      yield* thread("child");
      yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json=
        '{"lineage":{"relationshipToParent":"subagent","parentThreadId":"parent"}}' WHERE thread_id='child'`;
      yield* entry("report", "answer", "child", now);
      yield* entry("question", "answer", "child", now);
      yield* sql`UPDATE agenda_assistant_shadow_entries SET question_message_id=NULL WHERE entry_id='report'`;
      yield* sql`INSERT INTO orchestration_v2_projection_subagents
        (subagent_id,thread_id,parent_node_id,provider,child_thread_id,origin,status,completed_at,updated_at,payload_json,completion_delivery_state)
        VALUES ('task','parent','root','codex','child','app_owned','completed',${now},${now},
        '{"result":"text report and text question"}','acknowledged')`;
      const ids = () =>
        Effect.map(assistantAgendaRows(sql, now), (rows) => rows.map((row) => row.id).sort());
      assert.deepStrictEqual(yield* ids(), ["question", "report"]);
      yield* sql`UPDATE orchestration_v2_projection_subagents SET payload_json=
        '{"result":"text report and text question","completionDelivery":{"observedByRunId":"parent-run"}}'`;
      assert.deepStrictEqual(yield* ids(), ["question"]);
      yield* sql`UPDATE orchestration_v2_projection_subagents SET payload_json=json_set(payload_json,'$.result','different result')`;
      assert.deepStrictEqual(yield* ids(), ["question", "report"]);
      yield* sql`UPDATE orchestration_v2_projection_subagents SET payload_json=json_set(payload_json,'$.result','text report')`;
      yield* sql`INSERT INTO orchestration_v2_projection_messages (message_id,thread_id,run_id,role,streaming,created_at,updated_at,payload_json)
        VALUES ('ask','child',NULL,'user',0,${now},${now},'{"createdBy":"user"}')`;
      assert.deepStrictEqual(yield* ids(), ["question", "report"]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("routes a delegate's intermediate findings and bare recommendation to its parent", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* installAgendaSchema(sql);
      yield* installAssistantChanges(sql);
      yield* thread("child");
      yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json=
        '{"lineage":{"relationshipToParent":"subagent","parentThreadId":"parent"}}' WHERE thread_id='child'`;
      yield* sql`INSERT INTO orchestration_v2_projection_subagents
        (subagent_id,thread_id,parent_node_id,provider,child_thread_id,origin,status,completed_at,updated_at,payload_json,completion_delivery_state)
        VALUES ('task','parent','root','codex','child','app_owned','completed',${now},${now},
        '{"createdBy":"agent","result":"text trial","completionDelivery":{"observedByRunId":"owner-run"}}','acknowledged')`;
      yield* entry("progress", "answer", "child", now);
      yield* entry("trial", "decide", "child", now);
      yield* entry("choice", "decide", "child", now);
      yield* entry("login", "act", "child", now);
      yield* sql`UPDATE agenda_assistant_shadow_entries SET question_message_id=NULL`;
      yield* sql`UPDATE agenda_assistant_shadow_entries SET context='Approval needed' WHERE entry_id='choice'`;
      const ids = () =>
        Effect.map(assistantAgendaRows(sql, now), (rows) =>
          rows.map((row) => row.messageId).sort(),
        );
      yield* sql`UPDATE orchestration_v2_projection_subagents SET completion_delivery_state='pending'`;
      assert.strictEqual((yield* ids()).length, 4);
      yield* sql`DELETE FROM agenda_changes`;
      yield* sql`UPDATE orchestration_v2_projection_subagents SET completion_delivery_state='acknowledged'`;
      const changed = yield* sql`SELECT item_id FROM agenda_changes ORDER BY item_id`;
      assert.deepStrictEqual(
        changed.map((row) => row.item_id),
        ["progress", "shadow:m-choice", "shadow:m-trial"],
      );
      yield* sql`INSERT INTO orchestration_v2_projection_runs
        (run_id,thread_id,ordinal,provider,status,requested_at,completed_at,payload_json)
        VALUES ('owner-run','another',1,'codex','completed',${now},${now},'{}')`;
      assert.strictEqual((yield* ids()).length, 4);
      const changes = () =>
        Effect.map(sql`SELECT item_id FROM agenda_changes ORDER BY item_id`, (rows) =>
          rows.map((row) => row.item_id),
        );
      yield* sql`DELETE FROM agenda_changes`;
      yield* sql`UPDATE orchestration_v2_projection_runs SET thread_id='parent' WHERE run_id='owner-run'`;
      const visibleToUser = [MessageId.make("m-choice"), MessageId.make("m-login")];
      assert.deepStrictEqual(yield* ids(), visibleToUser);
      assert.deepStrictEqual(yield* changes(), ["progress", "shadow:m-choice", "shadow:m-trial"]);
      yield* sql`DELETE FROM agenda_changes`;
      yield* sql`INSERT INTO orchestration_v2_projection_messages (message_id,thread_id,run_id,role,streaming,created_at,updated_at,payload_json)
        VALUES ('ask','child',NULL,'user',0,${now},${now},'{"createdBy":"user"}')`;
      assert.deepStrictEqual(yield* changes(), ["progress", "shadow:m-choice", "shadow:m-trial"]);
      assert.strictEqual((yield* ids()).length, 4);
      yield* sql`DELETE FROM agenda_changes`;
      yield* sql`UPDATE orchestration_v2_projection_messages SET updated_at=${now} WHERE message_id='ask'`;
      yield* sql`UPDATE orchestration_v2_projection_runs SET thread_id=thread_id WHERE run_id='owner-run'`;
      assert.deepStrictEqual(yield* changes(), []);
      yield* sql`DELETE FROM orchestration_v2_projection_messages WHERE message_id='ask'`;
      assert.deepStrictEqual(yield* ids(), visibleToUser);
      assert.lengthOf(yield* changes(), 3);
      yield* sql`DELETE FROM agenda_changes`;
      yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json='{}' WHERE thread_id='child'`;
      assert.strictEqual((yield* ids()).length, 4);
      assert.lengthOf(yield* changes(), 3);
      yield* sql`DELETE FROM agenda_changes`;
      yield* sql`DELETE FROM orchestration_v2_projection_runs WHERE run_id='owner-run'`;
      assert.lengthOf(yield* changes(), 3);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("shows a finding like an answer with no question, until he dismisses it", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* installAgendaSchema(sql);
      yield* thread("thread-a");
      yield* entry("answer", "answer", "thread-a", "2026-12-17T13:00:00.000Z");
      yield* sql`INSERT INTO agenda_assistant_shadow_entries (entry_id,kind,thread_id,message_id,start_offset,
          end_offset,quote,decision_state,created_at)
        VALUES ('finding','answer','thread-a','m-finding',4,30,'the cache never reached the build host','open',
          '2026-12-17T14:00:00.000Z')`;
      const answers = () =>
        Effect.map(assistantAgendaRows(sql, now), (rows) =>
          rows.filter((row) => row.section === "answers").map((row) => row.id),
        );
      const rows = yield* assistantAgendaRows(sql, now);
      assert.deepStrictEqual(rows.find((row) => row.id === "finding")?.answer, {
        message: {
          threadId: ThreadId.make("thread-a"),
          messageId: MessageId.make("m-finding"),
          start: 4,
          end: 30,
        },
        question: null,
        questionText: null,
      });
      yield* sql`UPDATE agenda_assistant_shadow_entries SET question_start=0,question_end=13,
          question_quote='is it merged?' WHERE entry_id='answer'`;
      assert.deepStrictEqual(rows.find((row) => row.id === "answer")?.answer?.questionText, null);
      assert.deepStrictEqual(
        (yield* assistantAgendaRows(sql, now)).find((row) => row.id === "answer")?.answer,
        {
          message: {
            threadId: ThreadId.make("thread-a"),
            messageId: MessageId.make("m-answer"),
            start: 0,
            end: 10,
          },
          question: {
            threadId: ThreadId.make("thread-a"),
            messageId: MessageId.make("m-question"),
            start: 0,
            end: 13,
          },
          questionText: "is it merged?",
        },
      );
      assert.deepStrictEqual(yield* answers(), ["finding", "answer"]);

      const dismiss = (id: string, dismissed: boolean) =>
        dismissAnswer(sql, { id, dismissed }, "2026-12-17T20:00:00.000Z");
      assert.deepStrictEqual(yield* dismiss("finding", true), { updated: true });
      assert.deepStrictEqual(yield* answers(), ["answer"]);
      assert.deepStrictEqual(yield* dismiss("finding", false), { updated: true });
      assert.deepStrictEqual(yield* answers(), ["finding", "answer"]);
      // A row a later message of his ended stays ended; no other kind of row is touched.
      yield* sql`UPDATE agenda_assistant_shadow_entries SET decision_state='ended',end_reason='responded'
        WHERE entry_id='answer'`;
      assert.deepStrictEqual(yield* dismiss("answer", false), { updated: false });
      yield* entry("pick", "decide", "thread-a", "2026-12-17T11:00:00.000Z");
      assert.deepStrictEqual(yield* dismiss("pick", true), { updated: false });
      yield* entry("step", "act", "thread-a", now);
      yield* sql`UPDATE agenda_assistant_shadow_entries SET message_id='m-pick' WHERE entry_id='step'`;
      const done = (id: string, value: boolean) => setActionDone(sql, { id, done: value }, now);
      const cards = () =>
        assistantAgendaRows(sql, now).pipe(Effect.map((items) => items.map((item) => item.id)));
      assert.ok((yield* cards()).includes("act:step"));
      assert.deepStrictEqual(yield* done("pick", true), { updated: false });
      assert.deepStrictEqual(yield* done("step", true), { updated: true });
      assert.deepStrictEqual(yield* done("step", true), { updated: false });
      assert.ok(!(yield* cards()).includes("act:step"));
      assert.ok((yield* cards()).includes("shadow:m-pick"));
      assert.deepStrictEqual(yield* done("step", false), { updated: true });
      assert.ok((yield* cards()).includes("act:step"));
    }).pipe(Effect.provide(layer)),
  );

  // R42: one session asking several questions is one decision, each answerable on its own.
  it.effect("keeps every question of one message in one row until the last is answered", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* installAgendaSchema(sql);
      yield* thread("thread-a");
      yield* sql`INSERT INTO orchestration_v2_projection_messages (message_id,thread_id,run_id,role,
          streaming,created_at,updated_at,payload_json)
        VALUES ('m-reply','thread-a',NULL,'user',0,'2026-12-17T12:00:00.000Z','2026-12-17T12:00:00.000Z',
          ${JSON.stringify({ text: "2 is B" })})`;
      // Question 40 is partly answered in another thread.
      yield* thread("thread-b");
      yield* sql`INSERT INTO orchestration_v2_projection_messages (message_id,thread_id,run_id,role,
          streaming,created_at,updated_at,payload_json)
        VALUES ('m-other','thread-b',NULL,'user',0,'2026-12-17T12:30:00.000Z','2026-12-17T12:30:00.000Z',
          ${JSON.stringify({ text: "3 is B for now" })})`;
      for (const [start, state] of [
        [0, "open"],
        [20, "answered"],
        [40, "open"],
        [60, "open"],
      ] as const) {
        yield* sql`INSERT INTO agenda_assistant_shadow_entries (entry_id,kind,thread_id,message_id,start_offset,
            end_offset,quote,options_json,decision_state,created_at,answer_message_id,answer_option_id,
            answer_start,answer_end)
          VALUES (${`shadow:m-ask:${start}`},'decide','thread-a','m-ask',${start},${start + 10},
            ${`question ${start}`},
            ${JSON.stringify([{ id: `m-ask:${start}`, start, end: start + 1, label: "B" }])},${state},
            '2026-12-17T11:00:00.000Z',${state === "answered" ? "m-reply" : null},
            ${state === "answered" ? `m-ask:${start}` : null},${state === "answered" ? 2 : null},
            ${state === "answered" ? 6 : null})`;
      }
      yield* sql`UPDATE agenda_assistant_shadow_entries SET answer_message_id='m-other',
        answer_thread_id='thread-b',answer_start=0,answer_end=6 WHERE entry_id='shadow:m-ask:40'`;

      const rows = yield* assistantAgendaRows(sql, now);
      assert.deepStrictEqual(
        rows.map((row) => row.id),
        ["shadow:m-ask"],
      );
      const [row] = rows;
      assert.strictEqual(row?.text, "question 0");
      assert.deepStrictEqual(
        row?.decisionQuestions?.map((question) => question.state),
        ["open", "answered", "open", "open"],
      );
      assert.deepStrictEqual(row?.decisionQuestions?.[1]?.answer, {
        optionId: "m-ask:20",
        quote: {
          threadId: ThreadId.make("thread-a"),
          messageId: MessageId.make("m-reply"),
          start: 2,
          end: 6,
        },
        at: "2026-12-17T12:00:00.000Z",
      });
      assert.deepStrictEqual(row?.decisionQuestions?.[2]?.answer, {
        optionId: null,
        quote: {
          threadId: ThreadId.make("thread-b"),
          messageId: MessageId.make("m-other"),
          start: 0,
          end: 6,
        },
        at: "2026-12-17T12:30:00.000Z",
      });

      yield* sql`UPDATE agenda_assistant_shadow_entries SET decision_state='answered',
        answer_message_id='m-reply',ended_at='2026-12-17T13:00:00.000Z' WHERE decision_state='open'`;
      assert.deepStrictEqual(yield* assistantAgendaRows(sql, now), []);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("pages the answered decisions newest answer first", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* installAgendaSchema(sql);
      yield* thread("thread-a");
      for (const [message, endedAt] of [
        ["m-old", "2026-12-17T10:00:00.000Z"],
        ["m-new", "2026-12-17T12:00:00.000Z"],
        ["m-mid", "2026-12-17T11:00:00.000Z"],
      ] as const) {
        yield* sql`INSERT INTO agenda_assistant_shadow_entries (entry_id,kind,thread_id,message_id,start_offset,
            end_offset,quote,decision_state,created_at,ended_at)
          VALUES (${`shadow:${message}:0`},'decide','thread-a',${message},0,5,'which?','answered',
            '2026-12-17T09:00:00.000Z',${endedAt})`;
      }
      yield* entry("still-open", "decide", "thread-a", "2026-12-17T09:00:00.000Z");

      const first = yield* answeredDecisions(sql, { limit: 2 });
      assert.deepStrictEqual(
        first.items.map((item) => item.id),
        ["shadow:m-new", "shadow:m-mid"],
      );
      assert.deepStrictEqual(first.next, { at: "2026-12-17T11:00:00.000Z", id: "shadow:m-mid" });
      const second = yield* answeredDecisions(sql, { limit: 2, before: first.next! });
      assert.deepStrictEqual(
        second.items.map((item) => item.id),
        ["shadow:m-old"],
      );
      assert.strictEqual(second.next, null);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("surfaces summary, context, and option description on open decisions", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* installAgendaSchema(sql);
      yield* thread("thread-brief");
      const optionsJson = JSON.stringify([
        {
          id: "m-brief:20",
          start: 20,
          end: 28,
          label: "Option A",
          description: "Rolls out to host-a first",
        },
      ]);
      yield* sql`INSERT INTO agenda_assistant_shadow_entries (entry_id,kind,thread_id,message_id,start_offset,
          end_offset,quote,summary,context,options_json,decision_state,created_at)
        VALUES ('shadow:m-brief:0','decide','thread-brief','m-brief',0,18,'Which deploy path?',
          'Pick deploy path','Release is waiting on this choice.',${optionsJson},'open','2026-12-17T09:00:00.000Z')`;

      const rows = yield* assistantAgendaRows(sql, now);
      const decision = rows.find((row) => row.id === "shadow:m-brief");
      assert.strictEqual(decision?.text, "Pick deploy path");
      assert.strictEqual(decision?.context, "Release is waiting on this choice.");
      assert.strictEqual(decision?.decisionQuestions?.[0]?.text, "Pick deploy path");
      assert.strictEqual(
        decision?.decisionQuestions?.[0]?.options[0]?.description,
        "Rolls out to host-a first",
      );
    }).pipe(Effect.provide(layer)),
  );
});
