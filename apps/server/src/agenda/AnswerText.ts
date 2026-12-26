import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import {
  type AgendaAnswerTextInput,
  type AgendaAnswerTextResult,
  InfoItemsError,
} from "@t3tools/contracts/infoItems";

/** The most characters of an answering message one call returns. */
export const ANSWER_TEXT_LIMIT = 20_000;

/**
 * The text of one finished message of a live thread. The Agenda page carries answers as quotes
 * only, so the client fetches the whole message when the user opens the row.
 */
export const readAnswerText = Effect.fn("AnswerText.read")(function* ({
  threadId,
  messageId,
}: AgendaAnswerTextInput) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly text: string | null }>`
    SELECT json_extract(m.payload_json,'$.text') AS text
    FROM orchestration_v2_projection_messages m
    JOIN orchestration_v2_projection_threads t ON t.thread_id = m.thread_id
    WHERE m.thread_id = ${threadId} AND m.message_id = ${messageId}
      AND m.streaming = 0 AND t.deleted_at IS NULL
    LIMIT 1`.pipe(Effect.mapError((error) => new InfoItemsError({ message: error.message })));
  const text = rows[0]?.text;
  if (text === null || text === undefined) {
    return yield* new InfoItemsError({ message: "That message is not available." });
  }
  const points = Array.from(text);
  return {
    text: points.length > ANSWER_TEXT_LIMIT ? points.slice(0, ANSWER_TEXT_LIMIT).join("") : text,
    truncated: points.length > ANSWER_TEXT_LIMIT,
  } satisfies AgendaAnswerTextResult;
});
