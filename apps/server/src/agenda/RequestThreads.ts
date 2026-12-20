import {
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  InfoItemsError,
  type AgendaStartRequestThreadInput,
  type AgendaStartRequestThreadResult,
  MessageId,
  type ModelSelection,
  ThreadId,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";

import { requestScope } from "./OwnerContinuations.ts";

const refuse = (message: string) => new InfoItemsError({ message });

const quoted = (text: string) => `> ${text.replaceAll("\n", "\n> ")}`;

/** Each ask as its message wrote it, oldest first; the request text where none can be read. */
const firstMessage = (asks: ReadonlyArray<string>, fallback: string) =>
  `Work on this request of the user, quoted as they asked it:\n\n${(asks.length > 0
    ? asks
    : [fallback]
  )
    .map(quoted)
    .join("\n\n")}`;

interface StoreAsk {
  readonly threadId: string;
  readonly messageId: string;
  readonly start: number;
  readonly end: number | null;
}

/** One ask as its message wrote it: the span the assistant read, or the message from there on. */
const readAsk = (sql: SqlClient.SqlClient, ask: StoreAsk) =>
  sql<{ readonly text: string | null }>`
    SELECT json_extract(m.payload_json,'$.text') AS text
    FROM orchestration_v2_projection_messages m
    JOIN orchestration_v2_projection_threads t ON t.thread_id = m.thread_id
    WHERE m.thread_id = ${ask.threadId} AND m.message_id = ${ask.messageId}
      AND m.streaming = 0 AND t.deleted_at IS NULL`.pipe(
    Effect.map((rows) => rows[0]?.text?.slice(ask.start, ask.end ?? undefined).trim() ?? ""),
    Effect.orElseSucceed(() => ""),
  );

/**
 * Starts the one thread of an open request of the assistant's store and binds the request to it:
 * the row's `ownerThreadId` is the thread. The thread and its first message have ids derived from
 * the request, so a retry after a failure resumes the same launch, and a call for a request that
 * already has an owner thread returns that thread.
 */
export const startRequestThread = Effect.fn("RequestThreads.start")(function* (
  input: AgendaStartRequestThreadInput,
) {
  const sql = yield* SqlClient.SqlClient;
  const launcher = yield* ThreadLaunchService.ThreadLaunchService;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const fail = (error: { readonly message: string }) => refuse(error.message);

  const [item] = yield* sql<{
    readonly threadId: string;
    readonly ownerThreadId: string | null;
    readonly scope: string;
    readonly text: string;
  }>`
    SELECT (${requestScope(sql, input.itemId)}) AS scope, s.thread_id AS "threadId", s.owner_thread_id AS "ownerThreadId",
      COALESCE((SELECT l.quote FROM agenda_assistant_shadow_lines l WHERE l.item_id=s.item_id
        ORDER BY l.line_id LIMIT 1), '') AS text
    FROM agenda_assistant_shadow_items s WHERE s.item_id=${input.itemId} AND s.state='open'`.pipe(
    Effect.mapError(fail),
  );
  if (item === undefined) return yield* refuse(`No open request has the id ${input.itemId}.`);
  if (item.ownerThreadId !== null) {
    return {
      threadId: ThreadId.make(item.ownerThreadId),
      created: false,
    } satisfies AgendaStartRequestThreadResult;
  }

  const projectId =
    input.projectId ??
    (yield* threads.getThreadShell(ThreadId.make(item.threadId)).pipe(
      Effect.flatMap((shell) =>
        shell === null ? refuse("The thread that asked is gone.") : Effect.succeed(shell.projectId),
      ),
      Effect.mapError(fail),
    ));
  const project = yield* projects.getById(projectId).pipe(Effect.mapError(fail));
  const defaults = resolveProjectSettings(
    yield* serverSettings.getSettings,
    projectId,
    Option.getOrUndefined(project),
  ).settings;
  const modelSelection: ModelSelection | undefined =
    input.provider !== undefined && input.model !== undefined
      ? { instanceId: input.provider, model: input.model }
      : (defaults.defaultModelSelection ?? undefined);
  if (modelSelection === undefined) {
    return yield* refuse("Pass a provider and model: the project has no default.");
  }

  const storedAsks = yield* sql<StoreAsk>`
    WITH spans AS (
      SELECT a.thread_id AS "threadId", a.message_id AS "messageId", a.start_offset AS start,
        COALESCE(a.end_offset, (SELECT l.end_offset FROM agenda_assistant_shadow_lines l
          WHERE l.item_id=a.item_id AND l.source_message_id=a.message_id
            AND l.start_offset=a.start_offset LIMIT 1)) AS "end", a.at
      FROM agenda_assistant_shadow_asks a WHERE a.item_id=${input.itemId}
      UNION ALL
      SELECT l.source_thread_id,l.source_message_id,l.start_offset,l.end_offset,min(a.at)
      FROM agenda_assistant_shadow_lines l
      JOIN agenda_assistant_shadow_asks a ON a.item_id=l.item_id
        AND a.thread_id=l.source_thread_id AND a.message_id=l.source_message_id
      WHERE l.item_id=${input.itemId} AND l.start_offset IS NOT NULL AND l.end_offset IS NOT NULL
        AND l.status='open'
      GROUP BY l.line_id HAVING min(a.start_offset)<l.start_offset
        AND max(a.start_offset=l.start_offset)=0
    )
    SELECT "threadId","messageId",start,"end" FROM spans ORDER BY at,"messageId",start`.pipe(
    Effect.mapError(fail),
  );
  const asks = (yield* Effect.forEach(storedAsks, (ask) => readAsk(sql, ask))).filter(
    (text) => text !== "",
  );
  const threadId = ThreadId.make(`thread:request:${input.itemId}`);
  const launched = yield* launcher
    .launch({
      commandId: CommandId.make(`request-thread:${input.itemId}`),
      threadId,
      reuseExistingThread: true,
      projectId,
      title: Array.from(item.text).slice(0, 80).join("") || "Request",
      titleRenamed: true,
      modelSelection,
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      runtimeMode: defaults.defaultRuntimeMode,
      workspaceStrategy: { type: "root" },
      initialMessage: {
        messageId: MessageId.make(`request-thread:${input.itemId}`),
        text: firstMessage(asks, item.text),
        attachments: [],
      },
      createdBy: "system",
      creationSource: "server",
    })
    .pipe(
      Effect.mapError((error) => refuse(`Could not start the thread: ${String(error.message)}`)),
    );
  yield* sql
    .withTransaction(
      Effect.gen(function* () {
        const bound =
          yield* sql`UPDATE agenda_assistant_shadow_items SET owner_thread_id=${launched.threadId}
      WHERE item_id=${input.itemId} AND state='open'
        AND (owner_thread_id IS NULL OR owner_thread_id=${launched.threadId})
        AND (${requestScope(sql, input.itemId)})=${item.scope}
      RETURNING item_id`;
        if (!bound.length) return yield* refuse(`No open request has the id ${input.itemId}.`);
        // Only a successful explicit start can authorize recovery. Model-assigned owners have no receipt.
        if (
          asks.length === 0 ||
          asks.length !== storedAsks.length ||
          launched.threadId !== threadId
        )
          return;
        yield* sql`INSERT INTO agenda_request_starts(item_id,owner_thread_id,asker_thread_id,message_id,scope)
      SELECT s.item_id,s.owner_thread_id,s.thread_id,s.source_message_id,${item.scope}
      FROM agenda_assistant_shadow_items s
      JOIN orchestration_v2_projection_messages m ON m.thread_id=s.thread_id AND m.message_id=s.source_message_id
      WHERE s.item_id=${input.itemId} AND s.origin='assistant' AND m.role='user' AND m.streaming=0
        AND json_extract(m.payload_json,'$.createdBy')='user'
        AND json_extract(m.payload_json,'$.creationSource') IN ('web','mobile')
        AND EXISTS (SELECT 1 FROM agenda_assistant_shadow_asks a WHERE a.item_id=s.item_id
          AND a.thread_id=m.thread_id AND a.message_id=m.message_id)
      ON CONFLICT(item_id) DO NOTHING`;
      }),
    )
    .pipe(Effect.mapError(fail));
  return { threadId: launched.threadId, created: true } satisfies AgendaStartRequestThreadResult;
});
