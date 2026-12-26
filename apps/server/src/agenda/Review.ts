import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as Requests from "./Requests.ts";
import { extractionLimit } from "./Extraction.ts";
import {
  InfoItemsError,
  type AgendaCandidateDecision,
  type AgendaCandidatePage,
  type AgendaCandidateRead,
  type AgendaCandidateReceipt,
} from "@t3tools/contracts/infoItems";
import type { EnvironmentId, MessageId } from "@t3tools/contracts/baseSchemas";
import type { OpenItemId } from "@t3tools/contracts/orchestratorMcp";

const stale = new InfoItemsError({ message: "Agenda candidate changed or unavailable." });
const failure = (error: unknown) =>
  error === stale ? stale : new InfoItemsError({ message: "Could not access Agenda reviews." });
const pageSize = 20;
type Item = AgendaCandidatePage["items"][number];

export function makeCandidateReview(
  sql: SqlClient.SqlClient,
  open: Requests.Requests["Service"],
  sources: PubSub.PubSub<void>,
) {
  const watchCandidates = (environment: EnvironmentId, scope: AgendaCandidateRead["scope"]) =>
    Stream.unwrap(
      Effect.gen(function* () {
        if (
          environment !== scope.environmentId ||
          (scope.threadId !== null && scope.projectId === null)
        )
          return yield* stale;
        const subscription = yield* PubSub.subscribe(sources);
        const revision = Effect.fn("Agenda.candidateRevision")(function* () {
          if (scope.threadId === null) {
            const name = scope.projectId === null ? "all" : "project:" + scope.projectId;
            const [counter] = yield* sql<{
              revision: number;
            }>`SELECT COALESCE((SELECT revision FROM agenda_review_scopes WHERE scope=${name}),0) AS revision
            WHERE ${scope.projectId} IS NULL OR EXISTS (SELECT 1 FROM projection_projects WHERE project_id=${scope.projectId} AND deleted_at IS NULL AND archived_at IS NULL)`;
            if (!counter) return yield* stale;
            return counter.revision;
          }
          const [row] = yield* sql<{
            revision: number;
          }>`SELECT COALESCE(a.revision,0) AS revision FROM orchestration_v2_projection_threads t
      JOIN projection_projects p ON p.project_id=t.project_id AND p.deleted_at IS NULL AND p.archived_at IS NULL
      LEFT JOIN agenda_review_activity a ON a.thread_id=t.thread_id
      WHERE t.thread_id=${scope.threadId} AND t.project_id=${scope.projectId} AND t.archived_at IS NULL AND t.deleted_at IS NULL`;
          if (!row) return yield* stale;
          return row.revision;
        }, Effect.mapError(failure));
        return Stream.fromSubscription(subscription).pipe(
          Stream.prepend([undefined]),
          Stream.mapEffect(() => revision()),
          Stream.changes,
        );
      }),
    );
  const lookup = Effect.fn("Agenda.lookup")(function* (
    environment: EnvironmentId,
    { scope, after, ref, metadataOnly, targetAfter }: AgendaCandidateRead,
  ) {
    const { threadId, projectId, environmentId } = scope;
    if (
      environment !== environmentId ||
      (threadId !== null && projectId === null) ||
      (ref && after) ||
      (ref &&
        (ref.threadId !== threadId ||
          ref.projectId !== projectId ||
          ref.environmentId !== environment)) ||
      (after &&
        (after.window.environmentId !== environment ||
          after.window.projectId !== projectId ||
          after.window.threadId !== threadId ||
          after.environmentId !== environment ||
          (threadId !== null && after.threadId !== threadId) ||
          (projectId !== null && after.projectId !== projectId)))
    )
      return yield* stale;
    if (projectId !== null) {
      const [project] =
        yield* sql`SELECT 1 FROM projection_projects WHERE project_id=${projectId} AND deleted_at IS NULL AND archived_at IS NULL`;
      if (!project) return yield* stale;
    }
    if (threadId !== null) {
      const [thread] =
        yield* sql`SELECT 1 FROM orchestration_v2_projection_threads WHERE thread_id=${threadId} AND project_id=${projectId} AND archived_at IS NULL AND deleted_at IS NULL`;
      if (!thread) return yield* stale;
    }
    const partition =
      threadId !== null
        ? sql`AND c.thread_id=${threadId}`
        : projectId !== null
          ? sql`AND t.project_id=${projectId}`
          : sql``;
    const active = sql`FROM agenda_candidates c JOIN orchestration_v2_projection_threads t ON t.thread_id=c.thread_id
      AND t.deleted_at IS NULL AND t.archived_at IS NULL
      JOIN projection_projects p ON p.project_id=t.project_id AND p.deleted_at IS NULL AND p.archived_at IS NULL`;
    const filter = ref
      ? sql`AND c.sequence=${ref.sequence} AND c.start_offset=${ref.start} AND c.message_id=${ref.messageId} AND c.extractor_version=${ref.extractorVersion}`
      : after
        ? sql`AND c.sequence<=${after.sequence} AND (c.sequence<${after.sequence} OR c.start_offset>${after.start})`
        : sql``;
    if (after) {
      const [cursor] =
        yield* sql`SELECT 1 ${active} WHERE c.thread_id=${after.threadId} AND t.project_id=${after.projectId} AND c.message_id=${after.messageId} AND c.sequence=${after.sequence} AND c.start_offset=${after.start} AND c.extractor_version=${after.extractorVersion}`;
      if (!cursor) return yield* stale;
    }
    const rows = yield* sql<{
      threadId: Item["ref"]["threadId"];
      projectId: Item["ref"]["projectId"];
      threadTitle: string;
      messageId: MessageId;
      sequence: number;
      start: number;
      end: number;
      extractorVersion: number;
      kind: Item["kind"];
      at: string;
      version: number;
      action: AgendaCandidateDecision["action"] | null;
      target: OpenItemId | null;
    }>`
 SELECT c.thread_id AS threadId,t.project_id AS projectId,substr(t.title,1,160) AS threadTitle,c.message_id AS messageId,c.sequence,c.start_offset AS start,c.end_offset AS end,c.extractor_version AS extractorVersion,c.kind,
 c.revision AS at,COALESCE(r.version,0) AS version,r.action,r.target
 ${active} LEFT JOIN agenda_review_current r
 ON r.thread_id=c.thread_id AND r.message_id=c.message_id AND r.sequence=c.sequence AND r.start_offset=c.start_offset AND r.extractor_version=c.extractor_version
 WHERE 1=1 ${partition} ${filter} ORDER BY c.sequence DESC,c.start_offset LIMIT ${pageSize + 1}`;
    const items: Item[] = rows
      .slice(0, pageSize)
      .map(
        ({
          threadId,
          projectId,
          threadTitle,
          messageId,
          sequence,
          start,
          extractorVersion,
          kind,
          at,
          version,
          action,
          target,
        }) => ({
          ref: { environmentId, projectId, threadId, messageId, sequence, start, extractorVersion },
          threadTitle,
          kind,
          at,
          version,
          target,
          state:
            action === "create"
              ? "created"
              : action === "attach"
                ? "attached"
                : action === "dismiss"
                  ? "dismissed"
                  : "pending",
        }),
      );
    let source: string | null = null;
    const row = rows[0];
    if (ref && !row) return yield* stale;
    if (ref && row && !metadataOnly && !targetAfter) {
      const [message] = yield* sql<{
        text: string | null;
      }>`SELECT substr(json_extract(payload_json,'$.text'),1,${extractionLimit}) AS text
 FROM orchestration_v2_projection_messages WHERE message_id=${ref.messageId} AND thread_id=${threadId} AND streaming=0 AND updated_at=${row.at}`;
      if (!message?.text || row.end > message.text.length || row.start < 0 || row.end <= row.start)
        return yield* stale;
      source = message.text.slice(row.start, row.end);
    }
    return {
      items,
      next:
        rows.length > pageSize
          ? { ...items.at(-1)!.ref, window: { environmentId, projectId, threadId } }
          : null,
      source,
      action: rows[0]?.action,
    };
  });
  const read = Effect.fn("Agenda.readCandidates")(
    function* (environment: EnvironmentId, input: AgendaCandidateRead) {
      const { items, next, source } = yield* lookup(environment, input);
      const { threadId } = input.scope;
      const target = items[0]?.target;
      const isPending = input.ref && items[0]?.state === "pending";
      const available = sql`asker_thread_id=${threadId} AND closed_at IS NULL AND kind='request'`;
      const after = input.targetAfter;
      if (after) {
        if (!isPending) return yield* stale;
        const [cursor] =
          yield* sql`SELECT 1 FROM open_items WHERE ${available} AND item_id=${after}`;
        if (!cursor) return yield* stale;
      }
      const rows = isPending
        ? yield* sql<{ itemId: OpenItemId; text: string }>`
        SELECT item_id AS itemId,substr(text,1,160) AS text FROM open_items
        WHERE ${available} ${after ? sql`AND (created_at,item_id)<(SELECT created_at,item_id FROM open_items WHERE item_id=${after})` : sql``}
        ORDER BY created_at DESC,item_id DESC LIMIT ${pageSize + 1}`
        : [];
      const targets = rows.slice(0, pageSize);
      const targetNext = rows.length > pageSize ? targets.at(-1)!.itemId : null;
      const linkedText =
        input.ref && target && items[0]?.state === "attached"
          ? ((yield* sql<{
              text: string;
            }>`SELECT substr(text,1,160) AS text FROM open_items WHERE item_id=${target} AND asker_thread_id=${threadId}`)[0]
              ?.text ?? null)
          : null;
      return { items, next, source, targets, targetNext, linkedText } satisfies AgendaCandidatePage;
    },
    sql.withTransaction,
    Effect.mapError(failure),
  );

  const decide = Effect.fn("Agenda.decideCandidate")(
    function* (environment: EnvironmentId, input: AgendaCandidateDecision) {
      const { ref, action, version } = input;
      if ((action === "attach") !== (input.target !== undefined)) return yield* stale;
      const { threadId, messageId, sequence, start, extractorVersion } = ref;
      const current = yield* lookup(environment, { scope: ref, ref });
      const item = current.items[0]!;
      if (
        item.version === version + 1 &&
        current.action === action &&
        (action !== "attach" || item.target === input.target)
      )
        return { version: item.version, target: item.target };
      if (item.version !== version) return yield* stale;
      let target: OpenItemId | null = null;
      if (action === "drop-created") {
        if (item.state !== "created" || !item.target) return yield* stale;
        const [untouched] =
          yield* sql`SELECT 1 FROM open_items o WHERE item_id=${item.target} AND asker_thread_id=${threadId}
 AND closed_at IS NULL AND last_progress_at IS NULL AND blocked_on_thread_id IS NULL AND last_note IS NULL
 AND NOT EXISTS(SELECT 1 FROM info_items WHERE about_item_id=o.item_id)
 AND NOT EXISTS(SELECT 1 FROM agenda_review_current WHERE target=o.item_id AND action='attach')`;
        if (!untouched) return yield* stale;
        yield* open.close({ itemId: item.target, resolution: "dropped" });
      } else if (action === "undo") {
        if (item.state !== "attached" && item.state !== "dismissed") return yield* stale;
      } else {
        if (item.state !== "pending") return yield* stale;
        if (action === "attach") {
          const [work] =
            yield* sql`SELECT 1 FROM open_items WHERE item_id=${input.target!} AND kind='request' AND asker_thread_id=${threadId} AND closed_at IS NULL`;
          if (!work) return yield* stale;
          target = input.target!;
        } else if (action === "create") {
          const created = yield* open.create({
            kind: "request",
            text: current.source!,
            askerThreadId: threadId,
            sourceMessageId: messageId,
          });
          target = created.itemId;
        }
      }
      const at = DateTime.formatIso(yield* DateTime.now);
      yield* sql`INSERT INTO agenda_reviews(sequence,start_offset,extractor_version,version,thread_id,message_id,action,target,decided_at)
 VALUES(${sequence},${start},${extractorVersion},${version + 1},${threadId},${messageId},${action},${target},${at})`;
      return { version: version + 1, target } satisfies AgendaCandidateReceipt;
    },
    sql.withTransaction,
    Effect.mapError(failure),
    Effect.tap(() => PubSub.publish(sources, undefined)),
  );
  return { watchCandidates, readCandidates: read, decideCandidate: decide };
}
