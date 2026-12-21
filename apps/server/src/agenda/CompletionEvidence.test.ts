import { assert, it } from "@effect/vitest";
import { RunId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import {
  readAgendaCompletionEvidence,
  recordAgendaCompletionEvidence,
} from "./CompletionEvidence.ts";
import { installAgendaSchema } from "./Schema.ts";

it.effect("uses the applied turn receipt and retains each unfinished user goal", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* installAgendaSchema(sql);
    yield* sql`CREATE TABLE t3_jobs (job_id TEXT PRIMARY KEY, thread_id TEXT, state TEXT,
      exit_code INTEGER, ended_at TEXT)`;
    const threadId = ThreadId.make("thread:completion");
    let runId = RunId.make("run:completion");
    let ordinal = 0;
    const now = "2026-12-20T11:00:00Z";
    const read = () => readAgendaCompletionEvidence(sql, { threadId, runId });
    assert.equal((yield* read()).state, "off");
    yield* sql`INSERT INTO agenda_checkpoint (source, first_sequence) VALUES ('assistant', 1)`;
    assert.equal((yield* read()).state, "pending");
    const apply = Effect.fnUntraced(function* () {
      ordinal += 1;
      runId = RunId.make(`run:completion:${ordinal}`);
      yield* sql`INSERT INTO orchestration_v2_projection_runs (
        run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json
      ) VALUES (${runId}, ${threadId}, ${ordinal}, 'codex', 'completed', ${now}, ${now}, '{}')`;
      const [queue] = yield* sql<{ queue_id: number }>`INSERT INTO agenda_assistant_queue (
        thread_id, pass, key, upto_sequence, upto_at, state, created_at, updated_at
      ) VALUES (${threadId}, 'turn', ${runId}, ${ordinal}, ${now}, 'waiting', ${now}, ${now}) RETURNING queue_id`;
      assert.equal((yield* read()).state, "pending");
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`INSERT INTO agenda_assistant_calls (
          queue_id, thread_id, pass, upto_sequence, pack_version, attempts, state, at
        ) VALUES (${queue!.queue_id}, ${threadId}, 'turn', ${ordinal}, 'fixture', 1, 'applied', ${now})`;
          yield* recordAgendaCompletionEvidence(sql, {
            threadId,
            runId,
            sequence: ordinal,
            at: now,
          });
        }),
      );
    });
    yield* sql`INSERT INTO agenda_intake(thread_id,message_id,sequence,role,revision,created_at,extraction_json)
      VALUES (${threadId},'message:user',1,'user',${now},${now},'{"spans":[{"kind":"request","start":0,"end":19}]}')`;
    yield* sql`INSERT INTO agenda_intake(thread_id,message_id,sequence,role,revision,created_at,extraction_json)
      VALUES (${threadId},'message:without-hint',2,'user',${now},${now},'{"spans":[]}')`;
    for (const position of [3, 20]) {
      ordinal = position - 1;
      yield* sql`INSERT INTO agenda_intake(thread_id,message_id,sequence,role,revision,created_at)
        VALUES (${threadId},${`auto:${position}`},${position},'assistant',${now},${now})`;
      yield* apply();
      const gap = yield* read();
      assert.equal(gap.state, "untracked");
      if (gap.state !== "untracked") return yield* Effect.die("Missing source");
      assert.deepEqual(gap.unlinkedUserMessageIds?.slice().sort(), [
        "message:user",
        "message:without-hint",
      ]);
      assert.deepEqual(gap.unlinkedRequestMessageIds, ["message:user"]);
      assert.equal(gap.outstanding, 0);
    }
    yield* sql`INSERT INTO agenda_assistant_shadow_items (
      item_id, origin, state, thread_id, source_message_id, created_at
    ) VALUES ('request', 'assistant', 'open', ${threadId}, 'message:user', ${now})`;
    yield* sql`INSERT INTO agenda_assistant_shadow_lines (
      item_id, line_id, quote, source_message_id, status, status_at, status_by
    ) VALUES ('request', 1, 'Add coverage', 'message:user', 'open', ${now}, 'fixture'),
      ('request', 2, 'Verify history audit archive', 'message:user', 'claimed', ${now}, 'fixture')`;
    yield* sql`INSERT INTO agenda_assistant_shadow_evidence (
      item_id, line_id, kind, ref, by, at
    ) VALUES ('request', 2, 'receipt', 'archive-receipt', 'fixture', ${now})`;
    yield* sql`UPDATE agenda_assistant_shadow_items SET origin='promise',asks=1 WHERE item_id='request'`;
    yield* apply();
    const adopted = yield* read();
    assert.equal(adopted.state, "outstanding");
    yield* sql`UPDATE agenda_assistant_shadow_items SET origin='assistant' WHERE item_id='request'`;
    yield* apply();
    const partial = yield* read();
    assert.equal(partial.state, "outstanding");
    if (partial.state !== "outstanding") return yield* Effect.die("Missing partial scope");
    assert.deepEqual(partial.unlinkedUserMessageIds, ["message:without-hint"]);
    assert.isUndefined(partial.unlinkedRequestMessageIds);
    assert.equal(partial.outstanding, 1);
    assert.deepEqual(
      partial.lines.map((line) => line.lineId),
      [1, 2],
    );
    assert.deepEqual(
      partial.lines.map((line) => line.evidenceRef),
      [null, "archive-receipt"],
    );
    // A later empty extraction must retain the previous outstanding receipt when a repaired
    // projection temporarily moves the item outside the current thread scope.
    yield* sql`UPDATE agenda_assistant_shadow_items SET thread_id='other-thread', owner_thread_id='other-thread'
      WHERE item_id='request'`;
    yield* apply();
    const carried = yield* read();
    if (carried.state !== "outstanding") return yield* Effect.die("Missing carried scope");
    assert.equal(carried.outstanding, 1);
    assert.deepEqual(
      carried.lines.map((line) => line.lineId),
      [1, 2],
    );
    yield* sql`UPDATE agenda_assistant_shadow_items SET thread_id=${threadId}, owner_thread_id=NULL
      WHERE item_id='request'`;
    yield* sql`UPDATE agenda_assistant_shadow_lines SET source_thread_id=${threadId},
      start_offset=0,end_offset=12 WHERE line_id=1`;
    yield* sql`UPDATE agenda_intake SET extraction_json='{"spans":[
      {"kind":"request","start":0,"end":12},{"kind":"request","start":12,"end":40}
    ]}' WHERE message_id='message:user'`;
    yield* apply();
    const mixed = yield* read();
    if (mixed.state !== "outstanding") return yield* Effect.die("Missing mixed request");
    assert.deepEqual(mixed.unmatchedRequestSpans, [
      { messageId: "message:user", start: 12, end: 40 },
    ]);
    assert.equal(mixed.outstanding, 1);
    yield* sql`UPDATE agenda_assistant_shadow_lines SET source_thread_id=${threadId},
      start_offset=12,end_offset=40 WHERE line_id=2`;
    yield* apply();
    const linked = yield* read();
    if (linked.state !== "outstanding") return yield* Effect.die("Missing linked request");
    assert.isUndefined(linked.unmatchedRequestSpans);
    yield* sql`INSERT INTO agenda_assistant_shadow_items
      (item_id, origin, state, thread_id, source_message_id, created_at)
      VALUES ('earlier','assistant','open',${threadId},'old',${now})`;
    yield* sql`INSERT INTO agenda_assistant_shadow_lines
      (item_id,line_id,quote,source_message_id,status,status_at,status_by)
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<12)
      SELECT 'earlier',i,'old','old','open',${now},'fixture' FROM n`;
    yield* sql`UPDATE agenda_intake SET run_id=${`run:completion:${ordinal + 1}`} WHERE message_id='message:user'`;
    yield* apply();
    const crowded = yield* read();
    if (crowded.state !== "outstanding") return yield* Effect.die("Missing crowded scope");
    assert.equal(crowded.outstanding, 13);
    assert.lengthOf(crowded.lines, 12);
    assert.equal(crowded.lines[0]?.sourceMessageId, "message:user");
    yield* sql`UPDATE agenda_intake SET run_id=${`run:completion:${ordinal + 1}`} WHERE message_id='message:without-hint'`;
    yield* sql`INSERT INTO agenda_assistant_shadow_asks (item_id,thread_id,message_id,start_offset,at,relation,matched_by)
      VALUES ('request',${threadId},'message:without-hint',0,${now},'repeat','fixture')`;
    yield* apply();
    const repeated = yield* read();
    if (repeated.state !== "outstanding") return yield* Effect.die("Missing repeated scope");
    assert.equal(repeated.outstanding, 13);
    assert.lengthOf(repeated.lines, 12);
    assert.equal(repeated.lines[0]?.itemId, "request");
    assert.equal(repeated.lines[0]?.sourceMessageId, "message:user");
    yield* apply();
    const unrelated = yield* read();
    if (unrelated.state !== "outstanding") return yield* Effect.die("Missing unrelated scope");
    assert.isFalse(unrelated.lines.some((line) => line.itemId === "request"));
    yield* sql`DELETE FROM agenda_assistant_shadow_asks WHERE message_id='message:without-hint'`;
    yield* sql`DELETE FROM agenda_assistant_shadow_lines WHERE item_id='earlier'`;
    yield* sql`DELETE FROM agenda_assistant_shadow_items WHERE item_id='earlier'`;
    yield* sql`UPDATE agenda_assistant_shadow_items SET work_state='blocked', blocked_on_kind='user'`;
    yield* apply();
    const blocked = yield* read();
    assert.equal(blocked.state, "outstanding");
    if (blocked.state !== "outstanding") return yield* Effect.die("Missing blocked scope");
    assert.equal(blocked.blocked, 1);
    assert.equal(blocked.outstanding, 1);
    assert.deepEqual(
      blocked.lines.map((line) => line.blockedOnKind),
      ["user", null],
    );
    yield* sql`UPDATE agenda_assistant_shadow_items SET work_state='in_progress', blocked_on_kind=NULL`;
    yield* sql`UPDATE agenda_assistant_shadow_lines SET status='claimed' WHERE line_id=1`;
    yield* sql`INSERT INTO agenda_assistant_shadow_evidence (
      item_id, line_id, kind, ref, by, at
    ) VALUES ('request', 1, 'statement', 'said-done', 'fixture', ${now})`;
    yield* apply();
    assert.equal((yield* read()).state, "outstanding");
    yield* sql`INSERT INTO agenda_assistant_shadow_evidence (
      item_id, line_id, kind, ref, by, at
    ) VALUES ('request', 1, 'check', 'job:coverage-test', 'fixture', ${now})`;
    yield* sql`INSERT INTO t3_jobs VALUES ('coverage-test', ${threadId}, 'failed', 1, ${now})`;
    yield* apply();
    assert.equal((yield* read()).state, "outstanding");
    yield* sql`UPDATE t3_jobs SET state='stopped', exit_code=0`;
    yield* apply();
    assert.equal((yield* read()).state, "outstanding");
    yield* sql`UPDATE t3_jobs SET state='exited', thread_id='another-thread'`;
    yield* apply();
    assert.equal((yield* read()).state, "outstanding");
    yield* sql`UPDATE t3_jobs SET thread_id=${threadId}`;
    yield* sql`INSERT INTO agenda_assistant_shadow_items (
      item_id, origin, state, thread_id, created_at, closed_at, resolution
    ) VALUES ('declined', 'assistant', 'closed', ${threadId}, ${now}, ${now}, 'dropped')`;
    yield* apply();
    const complete = yield* read();
    assert.equal(complete.state, "reported_complete");
    if (complete.state !== "reported_complete") return yield* Effect.die("Missing completed scope");
    assert.equal(complete.declined, 1);
    yield* sql`INSERT INTO orchestration_v2_projection_runs (
      run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json
    ) VALUES ('run:newer', ${threadId}, ${ordinal + 1}, 'codex', 'completed', ${now}, ${now}, '{}')`;
    assert.equal((yield* read()).state, "pending");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
