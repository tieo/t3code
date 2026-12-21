import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import { wordsOf } from "./assistantPrompt.ts";
import { CARD_ANSWER_PREFIX } from "./cardAnswer.ts";

export const humanSource = (
  sql: SqlClient.SqlClient,
) => sql`json_extract(m.payload_json,'$.createdBy')='user'
    AND (json_extract(m.payload_json,'$.creationSource') IN ('web','mobile')
      OR (json_extract(m.payload_json,'$.creationSource')='server' AND m.message_id GLOB 'voice:*')
      OR (json_extract(m.payload_json,'$.creationSource')='provider' AND
          (m.message_id GLOB 'voice-completed:*' OR json_extract(m.payload_json,'$.voiceHandoff')=1))
      OR m.message_id LIKE ${`${CARD_ANSWER_PREFIX}%`})`;

export interface MatchHistory {
  readonly id: string;
  readonly original: string;
  readonly retained: ReadonlyArray<string>;
  readonly earlierQuestionsForContextOnly?: ReadonlyArray<string>;
  readonly followUp: string;
}

// Legacy cards lack a request binding. Only a unique question following the initiating
// message can supply context. Its answer never grants permission to the current request.
export const readMatchSource = Effect.fn("AgendaAssistant.readMatchSource")(function* (
  sql: SqlClient.SqlClient,
  sourceId: string,
  at: string,
) {
  const human = humanSource(sql);
  const [source] = yield* sql<{
    readonly thread: string;
    readonly text: string | null;
    readonly at: string;
  }>`
    SELECT thread_id AS thread, json_extract(payload_json,'$.text') AS text, created_at AS at
    FROM orchestration_v2_projection_messages m WHERE message_id=${sourceId} AND created_at<${at}
      AND role='user' AND streaming=0 AND ${human}`;
  if (!source?.text) return null;
  const original = source.text.slice(0, 4000);
  const [schema] =
    yield* sql`SELECT 1 FROM pragma_table_info('info_items') WHERE name='withdrawn_at'`;
  if (!schema) return { original };
  const cards = yield* sql<{ readonly text: string }>`
    SELECT c.text FROM info_items c
    WHERE c.thread_id=${source.thread} AND c.source='agent' AND c.kind='decide'
      AND c.created_at>${source.at} AND c.created_at<${at} AND c.done_at<${at}
      AND length(c.answer)>0 AND (c.withdrawn_at IS NULL OR c.withdrawn_at>${at})
      AND (SELECT message_id FROM (
        SELECT message_id,payload_json FROM orchestration_v2_projection_messages
        WHERE thread_id=c.thread_id AND created_at<c.created_at
        ORDER BY created_at DESC,message_id DESC LIMIT 20
      ) m WHERE ${human} LIMIT 1)=${sourceId}`;
  const words = wordsOf(source.text);
  const matching = cards.filter(
    (card) => [...wordsOf(card.text)].filter((word) => words.has(word)).length >= 2,
  );
  const [only] = matching;
  return only && matching.length === 1
    ? { original, earlierQuestionsForContextOnly: [only.text.slice(0, 800)] }
    : { original };
});
