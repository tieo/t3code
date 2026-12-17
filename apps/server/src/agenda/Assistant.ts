// The Agenda assistant: reads every committed message of a thread once with a cheap model and a
// fixed pack, and turns it into requests, decisions and evidence. Replay runs a pack over stored
// messages and returns what a pass would apply, so a pack is calibrated on exactly what T3 sends.
import {
  type AgendaAssistantInput,
  type AgendaAssistantReplayInput,
  type AgendaAssistantReplayPass,
  type AgendaAssistantReplayResult,
  AGENDA_ASSISTANT_REPLAY_MAX_PASSES,
  ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import {
  likelyItems,
  parseAnswer,
  type PlannedPass,
  planThreadPasses,
  RECENTLY_CLOSED_LIMIT,
  renderInput,
  renderSystem,
  type Resolved,
  resolveAnswer,
  type StoredMessage,
} from "./assistantPrompt.ts";
import * as Requests from "./Requests.ts";

const CALL_TIMEOUT = "60 seconds";
const REPLAY_CONCURRENCY = 3;
const DEFAULT_REPLAY_PASSES = 20;
const RECENTLY_CLOSED_DAYS = 30;
const CARD_ANSWER_PREFIX = "message:info-answer:";

export class AgendaAssistantStorageError extends Schema.TaggedError<AgendaAssistantStorageError>()(
  "AgendaAssistantStorageError",
  { operation: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not ${this.operation} for the Agenda assistant.`;
  }
}

export class AgendaAssistant extends Context.Service<
  AgendaAssistant,
  {
    readonly replay: (
      input: AgendaAssistantReplayInput,
    ) => Effect.Effect<AgendaAssistantReplayResult, AgendaAssistantStorageError>;
  }
>()("t3/agenda/Assistant/AgendaAssistant") {}

/** The model's answer resolved against the labels of the input it read. */
function resolveOrRefuse(answer: string, input: AgendaAssistantInput): Resolved {
  let parsed: unknown;
  try {
    parsed = parseAnswer(answer);
  } catch {
    return {
      result: null,
      errors: ["The answer is not JSON."],
      warnings: [],
      normalized: 0,
      deferred: 0,
    };
  }
  const byPrefix = (prefix: string) =>
    new Map(Object.entries(input.labels).filter(([key]) => key.startsWith(prefix)));
  const items = new Map([...byPrefix("i"), ...byPrefix("c")]);
  return resolveAnswer(parsed, {
    pass: input.pass,
    messages: new Map(
      input.messages.map((message) => [
        message.id,
        { id: input.labels[message.id] ?? message.id, text: message.text, who: message.who },
      ]),
    ),
    items,
    decisions: byPrefix("d"),
    answers: byPrefix("a"),
    facts: byPrefix("f"),
  });
}

/** Words of the new messages as an FTS5 query: any word matches, best matches first. */
function closedMatchQuery(texts: ReadonlyArray<string>): string | null {
  const words = new Set<string>();
  for (const text of texts) {
    for (const word of text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []) {
      words.add(word);
      if (words.size === 32) break;
    }
  }
  return words.size === 0 ? null : [...words].map((word) => `"${word}"`).join(" OR ");
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const settings = yield* ServerSettings.ServerSettingsService;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const fileSystem = yield* FileSystem.FileSystem;
  // open_items is created by the request service; its index is kept beside it by triggers.
  yield* Requests.Requests;
  const storageError = (operation: string) => (cause: unknown) =>
    new AgendaAssistantStorageError({ operation, cause });

  const ftsExisted = yield* sql<{ readonly n: number }>`
    SELECT count(*) AS n FROM sqlite_master WHERE name='open_items_fts'`;
  yield* Effect.all([
    sql`CREATE VIRTUAL TABLE IF NOT EXISTS open_items_fts USING fts5(text, content='open_items', content_rowid='rowid')`,
    sql`CREATE TRIGGER IF NOT EXISTS open_items_fts_insert AFTER INSERT ON open_items BEGIN
      INSERT INTO open_items_fts(rowid,text) VALUES (new.rowid,new.text); END`,
    sql`CREATE TRIGGER IF NOT EXISTS open_items_fts_delete AFTER DELETE ON open_items BEGIN
      INSERT INTO open_items_fts(open_items_fts,rowid,text) VALUES('delete',old.rowid,old.text); END`,
    sql`CREATE TRIGGER IF NOT EXISTS open_items_fts_update AFTER UPDATE OF text ON open_items BEGIN
      INSERT INTO open_items_fts(open_items_fts,rowid,text) VALUES('delete',old.rowid,old.text);
      INSERT INTO open_items_fts(rowid,text) VALUES (new.rowid,new.text); END`,
  ]).pipe(Effect.mapError(storageError("create the item index")));
  if (ftsExisted[0]?.n === 0) {
    yield* sql`INSERT INTO open_items_fts(open_items_fts) VALUES('rebuild')`.pipe(
      Effect.mapError(storageError("build the item index")),
    );
  }

  /**
   * A thread's messages in commit order, marked user (typed, or a card answer), agent or other
   * (context only). One without an intake position takes the next recorded one after it, 0 before
   * the first, or one past the last.
   */
  const threadMessages = Effect.fn("AgendaAssistant.threadMessages")(function* (
    threadId: string,
    request: AgendaAssistantReplayInput,
  ) {
    const rows = yield* sql<{
      readonly messageId: string;
      readonly who: "user" | "agent" | "other";
      readonly sequence: number | null;
      readonly runId: string | null;
      readonly createdAt: string;
      readonly text: string | null;
    }>`SELECT m.message_id AS "messageId", i.sequence, m.run_id AS "runId",
        m.created_at AS "createdAt", json_extract(m.payload_json,'$.text') AS text,
        CASE
          WHEN m.role='assistant' THEN 'agent'
          WHEN json_extract(m.payload_json,'$.createdBy')='user'
            AND (json_extract(m.payload_json,'$.creationSource') IN ('web','mobile')
              OR m.message_id LIKE ${`${CARD_ANSWER_PREFIX}%`}) THEN 'user'
          ELSE 'other'
        END AS who
      FROM orchestration_v2_projection_messages m
      LEFT JOIN agenda_intake i ON i.thread_id=m.thread_id AND i.message_id=m.message_id
        AND i.revision=m.updated_at
      WHERE m.thread_id=${threadId} AND m.streaming=0 AND m.role IN ('user','assistant')
        AND m.created_at>=${request.since ?? ""} AND m.created_at<=${request.until ?? "9999"}
      ORDER BY m.created_at, m.message_id`;
    const firstPositioned = rows.findIndex((row) => row.sequence !== null);
    const last = rows.findLast((row) => row.sequence !== null)?.sequence ?? 0;
    const messages: StoredMessage[] = rows.map((row, index) => ({
      id: row.messageId,
      who: row.who,
      sequence:
        row.sequence ??
        (firstPositioned === -1 || index < firstPositioned
          ? 0
          : (rows.slice(index + 1).find((next) => next.sequence !== null)?.sequence ?? last + 1)),
      runId: row.runId,
      at: row.createdAt,
      text: row.text ?? "",
    }));
    return messages.filter(
      (message) => request.uptoSequence === undefined || message.sequence <= request.uptoSequence,
    );
  });

  /** One pass's input as the model reads it, with the map from its labels back to ids. */
  const buildInput = Effect.fn("AgendaAssistant.buildInput")(function* (
    threadId: ThreadId,
    planned: PlannedPass,
  ) {
    const at = planned.at;
    const factsSince = planned.since ?? planned.messages[0]?.at ?? at;
    const labels: Record<string, string> = {};
    const label = (prefix: string, index: number, id: string) => {
      const key = `${prefix}${index + 1}`;
      labels[key] = id;
      return key;
    };
    const newText = planned.messages
      .filter((message) => !message.context)
      .map((message) => message.text)
      .join("\n");

    const open = yield* sql<{
      readonly id: string;
      readonly text: string;
      readonly asker: string;
      readonly waitUntil: string | null;
    }>`
      SELECT item_id AS id, text, asker_thread_id AS asker, wait_until AS "waitUntil"
      FROM open_items WHERE created_at<=${at} AND (closed_at IS NULL OR closed_at>${at})
      ORDER BY created_at, item_id`;
    // Items made before lines exist have one line, their whole text.
    const items = open.map((item, index) => ({
      id: label("i", index, item.id),
      quote: item.text,
      lines: [item.text],
      asks: 1,
      state: item.waitUntil !== null && item.waitUntil > at ? "waiting" : "open",
      here: item.asker === threadId,
      likely: false,
    }));
    const likely = new Set(
      likelyItems(
        items.filter((item) => !item.here),
        newText,
      ),
    );
    const query = closedMatchQuery([newText]);
    const since = DateTime.formatIso(
      DateTime.subtract(DateTime.makeUnsafe(at), { days: RECENTLY_CLOSED_DAYS }),
    );
    const closed =
      query === null
        ? []
        : yield* sql<{
            readonly id: string;
            readonly text: string;
            readonly closedAt: string;
            readonly resolution: string | null;
          }>`
            SELECT o.item_id AS id, o.text, o.closed_at AS "closedAt", o.resolution
            FROM open_items_fts f JOIN open_items o ON o.rowid=f.rowid
            WHERE open_items_fts MATCH ${query} AND o.closed_at>${since} AND o.closed_at<=${at}
            ORDER BY bm25(open_items_fts) LIMIT ${RECENTLY_CLOSED_LIMIT}`;
    const thread = yield* sql<{ readonly title: string }>`
      SELECT title FROM orchestration_v2_projection_threads WHERE thread_id=${threadId}`;
    const decisions = yield* sql<{ readonly id: string; readonly text: string }>`
      SELECT item_id AS id, text FROM info_items
      WHERE thread_id=${threadId} AND kind IN ('decide','act') AND source='agent' AND created_at<=${at}
        AND (done_at IS NULL OR done_at>${at}) AND (ended_at IS NULL OR ended_at>${at})
        AND (withdrawn_at IS NULL OR withdrawn_at>${at})
      ORDER BY created_at, item_id`;
    const jobs =
      planned.pass === "turn"
        ? yield* sql<{
            readonly id: string;
            readonly label: string | null;
            readonly command: string;
            readonly state: string;
            readonly exitCode: number | null;
          }>`
            SELECT job_id AS id, label, command, state, exit_code AS "exitCode" FROM t3_jobs
            WHERE thread_id=${threadId} AND ended_at>${factsSince} AND ended_at<=${at}
            ORDER BY ended_at, job_id`
        : [];
    const answered =
      planned.pass === "turn"
        ? yield* sql<{ readonly id: string; readonly text: string }>`
            SELECT item_id AS id, text FROM info_items
            WHERE thread_id=${threadId} AND answer IS NOT NULL AND done_at>${factsSince} AND done_at<=${at}
            ORDER BY done_at, item_id`
        : [];
    const input: AgendaAssistantInput = {
      pass: planned.pass,
      items: items.map((item) => ({ ...item, likely: likely.has(item) })),
      closed: closed.map((item, index) => ({
        id: label("c", index, item.id),
        quote: item.text,
        closedAt: item.closedAt,
        resolution: item.resolution ?? "done",
      })),
      thread: {
        title: thread[0]?.title ?? "",
        decisions: decisions.map((decision, index) => ({
          id: label("d", index, decision.id),
          quote: decision.text,
        })),
        // Answer entries are written from phase 2 on; until then none is waiting.
        answers: [],
      },
      facts: [
        ...jobs.map((job) => ({
          ref: `job:${job.id}`,
          text: `job ${JSON.stringify(job.label ?? job.command.slice(0, 120))} ${job.state}${job.exitCode === null ? "" : `, exit ${job.exitCode}`}`,
        })),
        ...answered.map((card) => ({
          ref: `card:${card.id}`,
          text: `card answered: ${JSON.stringify(card.text.slice(0, 120))}`,
        })),
      ].map((fact, index) => ({ id: label("f", index, fact.ref), text: fact.text })),
      messages: planned.messages.map((message, index) => ({
        id: label("m", index, message.id),
        who: message.who,
        at: message.at,
        context: message.context,
        text: message.text,
      })),
      labels,
    };
    return input;
  });

  const runPass = Effect.fn("AgendaAssistant.runPass")(function* (
    request: AgendaAssistantReplayInput,
    system: string,
    threadId: ThreadId,
    planned: PlannedPass,
  ) {
    const input = yield* buildInput(threadId, planned);
    const prompt = renderInput(input);
    const base = {
      threadId,
      pass: planned.pass,
      fromSequence: planned.fromSequence,
      uptoSequence: planned.uptoSequence,
      input,
      prompt,
    };
    const none = { result: null, warnings: [], normalized: 0, deferred: 0 };
    if (request.buildOnly === true) {
      return { ...base, ...none, ranOn: null, answer: null, errors: [], durationMs: 0 };
    }
    const { agendaAssistant, textGenerationModelSelection } = yield* settings.getSettings.pipe(
      Effect.mapError(storageError("read the assistant's settings")),
    );
    const modelSelection =
      request.modelSelection ?? agendaAssistant.modelSelection ?? textGenerationModelSelection;
    const started = yield* Clock.currentTimeMillis;
    const generated = yield* Effect.scoped(
      Effect.gen(function* () {
        // Providers run in a working directory; the assistant must not read a checkout.
        const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-agenda-assistant-" });
        return yield* textGeneration
          .generateAgendaText({ cwd, system, prompt, modelSelection })
          .pipe(Effect.timeout(CALL_TIMEOUT));
      }),
    ).pipe(Effect.result);
    const durationMs = Math.max(0, (yield* Clock.currentTimeMillis) - started);
    if (Result.isFailure(generated)) {
      const error = generated.failure;
      return {
        ...base,
        ...none,
        ranOn: modelSelection,
        answer: null,
        errors: [
          error._tag === "TimeoutError" ? "The model did not answer in 60 s." : error.message,
        ],
        durationMs,
      };
    }
    const answer = generated.success.answer;
    const resolved = resolveOrRefuse(answer, input);
    return {
      ...base,
      ranOn: generated.success.ranOn ?? modelSelection,
      answer,
      result: resolved.result,
      errors: resolved.errors,
      warnings: resolved.warnings,
      normalized: resolved.normalized,
      deferred: resolved.deferred,
      durationMs,
    };
  });

  const replay: AgendaAssistant["Service"]["replay"] = Effect.fn("AgendaAssistant.replay")(
    function* (request) {
      const threads =
        request.threadId !== undefined
          ? [request.threadId]
          : (request.since === undefined
              ? yield* sql<{ readonly threadId: string }>`
                  SELECT DISTINCT thread_id AS "threadId" FROM agenda_intake
                  WHERE sequence>=${request.fromSequence}
                    AND sequence<=${request.uptoSequence ?? Number.MAX_SAFE_INTEGER}`
              : yield* sql<{ readonly threadId: string }>`
                  SELECT DISTINCT thread_id AS "threadId" FROM orchestration_v2_projection_messages
                  WHERE created_at>=${request.since} AND created_at<=${request.until ?? "9999"}`
            ).map((row) => row.threadId);
      const planned: Array<{ readonly threadId: ThreadId; readonly pass: PlannedPass }> = [];
      for (const threadId of threads) {
        const messages = yield* threadMessages(threadId, request);
        for (const pass of planThreadPasses(messages, request.fromSequence)) {
          planned.push({ threadId: ThreadId.make(threadId), pass });
        }
      }
      planned.sort(
        (a, b) =>
          a.pass.uptoSequence - b.pass.uptoSequence ||
          a.pass.at.localeCompare(b.pass.at) ||
          (a.pass.pass === b.pass.pass ? 0 : a.pass.pass === "ask" ? -1 : 1),
      );
      const limit = Math.min(
        request.maxPasses ?? DEFAULT_REPLAY_PASSES,
        AGENDA_ASSISTANT_REPLAY_MAX_PASSES,
      );
      const system = renderSystem(request.pack);
      const passes: ReadonlyArray<AgendaAssistantReplayPass> = yield* Effect.forEach(
        planned.slice(0, limit),
        (entry) => runPass(request, system, entry.threadId, entry.pass),
        { concurrency: REPLAY_CONCURRENCY },
      );
      return { passes, truncated: planned.length > limit };
    },
    (effect) =>
      effect.pipe(
        Effect.catchTags({
          SqlError: (cause) => Effect.fail(storageError("read stored messages")(cause)),
        }),
      ),
  );

  return AgendaAssistant.of({ replay });
});

export const layer = Layer.effect(AgendaAssistant, make);
