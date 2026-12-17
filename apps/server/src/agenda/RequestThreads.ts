import {
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  InfoItemsError,
  type AgendaQuote,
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
import * as Requests from "./Requests.ts";

const refuse = (message: string) => new InfoItemsError({ message });

const quoted = (text: string) => `> ${text.replaceAll("\n", "\n> ")}`;

/** Each ask as its message wrote it, oldest first; the request text where none can be read. */
const firstMessage = (asks: ReadonlyArray<string>, fallback: string) =>
  `Work on this request of the user, quoted as they asked it:\n\n${(asks.length > 0 ? asks : [fallback])
    .map(quoted)
    .join("\n\n")}`;

const readAsk = (sql: SqlClient.SqlClient, quote: AgendaQuote) =>
  sql<{ readonly text: string | null }>`
    SELECT json_extract(m.payload_json,'$.text') AS text
    FROM orchestration_v2_projection_messages m
    JOIN orchestration_v2_projection_threads t ON t.thread_id = m.thread_id
    WHERE m.thread_id = ${quote.threadId} AND m.message_id = ${quote.messageId}
      AND m.streaming = 0 AND t.deleted_at IS NULL`.pipe(
    Effect.map((rows) => rows[0]?.text?.slice(quote.start, quote.end).trim() ?? ""),
    Effect.orElseSucceed(() => ""),
  );

/**
 * Starts the one thread of an open request and binds the request to it. The thread and its first
 * message have ids derived from the request, so a retry after a failure resumes the same launch
 * and a second call after success only reads the binding back.
 */
export const startRequestThread = Effect.fn("RequestThreads.start")(function* (
  input: AgendaStartRequestThreadInput,
) {
  const requests = yield* Requests.Requests;
  const launcher = yield* ThreadLaunchService.ThreadLaunchService;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const fail = (error: { readonly message: string }) => refuse(error.message);

  const [item] = yield* requests
    .list({ state: "open", itemId: input.itemId })
    .pipe(Effect.mapError(fail));
  if (item === undefined) return yield* refuse(`No open request has the id ${input.itemId}.`);
  const bound = yield* requests.boundThread(input.itemId).pipe(Effect.mapError(fail));
  if (bound !== null)
    return { threadId: bound, created: false } satisfies AgendaStartRequestThreadResult;

  const projectId =
    input.projectId ??
    (yield* threads.getThreadShell(item.askerThreadId).pipe(
      Effect.map((shell) => shell.projectId),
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

  const sql = yield* SqlClient.SqlClient;
  const asks = (yield* Effect.forEach(input.asks ?? [], (quote) => readAsk(sql, quote))).filter(
    (text) => text !== "",
  );
  const threadId = ThreadId.make(`thread:request:${input.itemId}`);
  const launched = yield* launcher
    .launch({
      commandId: CommandId.make(`request-thread:${input.itemId}`),
      threadId,
      reuseExistingThread: true,
      projectId,
      title: Array.from(item.text).slice(0, 80).join(""),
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
  yield* requests
    .bindThread({ itemId: input.itemId, threadId: launched.threadId })
    .pipe(Effect.mapError(fail));
  return { threadId: launched.threadId, created: true } satisfies AgendaStartRequestThreadResult;
});
