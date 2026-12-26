import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { ANSWER_TEXT_LIMIT, readAnswerText } from "./AnswerText.ts";
import { InfoItemsError } from "@t3tools/contracts/infoItems";
import { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";

const layer = Layer.mergeAll(SqlitePersistence.layerMemory, NodeCrypto.layer);
const threadId = ThreadId.make("thread-answer");
const at = "2026-12-17T10:00:00.000Z";

const seed = (text: string, deleted = false) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT OR REPLACE INTO orchestration_v2_projection_threads
      (thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,deleted_at,payload_json)
      VALUES (${threadId},'project','Answers','codex','default','default',${at},${at},${deleted ? at : null},'{}')`;
    yield* sql`INSERT OR REPLACE INTO orchestration_v2_projection_messages
      (message_id,thread_id,role,streaming,created_at,updated_at,payload_json)
      VALUES ('answer-1',${threadId},'assistant',0,${at},${at},${JSON.stringify({ text })})`;
  });

it.effect("returns the whole answering message, cut only past the limit", () =>
  Effect.gen(function* () {
    yield* seed("The export is ready.\n\nIt has two sheets.");
    const whole = yield* readAnswerText({ threadId, messageId: MessageId.make("answer-1") });
    assert.deepStrictEqual(whole, {
      text: "The export is ready.\n\nIt has two sheets.",
      truncated: false,
    });
    yield* seed("a".repeat(ANSWER_TEXT_LIMIT + 5));
    const cut = yield* readAnswerText({ threadId, messageId: MessageId.make("answer-1") });
    assert.strictEqual(cut.text.length, ANSWER_TEXT_LIMIT);
    assert.isTrue(cut.truncated);
  }).pipe(Effect.provide(layer)),
);

it.effect("refuses a message that does not exist or whose thread is deleted", () =>
  Effect.gen(function* () {
    yield* seed("hello");
    const missing = yield* Effect.flip(
      readAnswerText({ threadId, messageId: MessageId.make("nope") }),
    );
    assert.instanceOf(missing, InfoItemsError);
    yield* seed("hello", true);
    const deleted = yield* Effect.flip(
      readAnswerText({ threadId, messageId: MessageId.make("answer-1") }),
    );
    assert.instanceOf(deleted, InfoItemsError);
  }).pipe(Effect.provide(layer)),
);
