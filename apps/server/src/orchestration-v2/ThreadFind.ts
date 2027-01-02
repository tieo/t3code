import { ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestrationV2TurnItemJson,
  OrchestrationV2SearchThreadInput,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2SearchThreadResult,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import {
  countThreadSearchOccurrences,
  findThreadSearchOccurrences,
} from "@t3tools/shared/threadSearch";
import { claudeResumeCompactionAge } from "@t3tools/shared/claudeCompaction";
import { questionAnswerEntries } from "@t3tools/shared/questionAnswers";
import { htmlRenderFromToolItem, mcpAppFromToolItem } from "@t3tools/shared/toolOutput";
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as MutableHashMap from "effect/MutableHashMap";
import * as Option from "effect/Option";
import * as RcRef from "effect/RcRef";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as SqlClient from "effect/sql/SqlClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { extractedTextPath } from "../attachmentPaths.ts";
import { resolveAttachmentPathById } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as ErrorReporting from "../observability/ErrorReporting.ts";
import { JAVASCRIPT_TRIM_WHITESPACE } from "./deferredCommandMessage.ts";
import { opensWindowsDrivePaths } from "../workspace/hostDrivePath.ts";
import {
  ProjectionStoreReadError,
  ProjectionStoreThreadNotFoundError,
  type ProjectionStoreV2Error,
} from "./ProjectionStore.ts";

interface FindRow {
  readonly position: number;
  readonly visibility: OrchestrationV2ProjectedTurnItem["visibility"];
  readonly sourceThreadId: ThreadId;
  readonly sourceItemId: TurnItemId;
}
interface FindPayload extends FindRow {
  readonly payload: string;
  readonly entryId: string;
  readonly runId: OrchestrationV2TurnItem["runId"];
  readonly type: OrchestrationV2TurnItem["type"];
  readonly emptyText: boolean;
}
interface FindDocument extends FindRow {
  readonly entryId: string;
  readonly runId: OrchestrationV2TurnItem["runId"];
  readonly count: number;
}
interface RenderedDocument extends Omit<FindDocument, "count"> {
  readonly visual?: boolean;
  readonly segments: readonly string[];
  readonly sourceLength: number;
  /** The text and its words, until a query could be in them. `segments` is empty until then. */
  readonly unparsed?: { readonly key: TextKey; readonly words: string };
}
type CompletedScans = Map<
  string,
  {
    sequence: number;
    documents: readonly FindDocument[];
  }
>;
/** A searched item the index lists whose text has not been read yet. */
interface UnreadSlot extends FindRow {
  readonly entryId: string;
  readonly runId: OrchestrationV2TurnItem["runId"];
  readonly type: OrchestrationV2TurnItem["type"];
}
interface CachedDocument extends RenderedDocument {
  readonly type: OrchestrationV2TurnItem["type"];
}
type Slot = UnreadSlot | CachedDocument | RenderedDocument;
// Rendered messages of the last searched thread, kept across new events.
interface RenderedSnapshot {
  current:
    | {
        key: string;
        sequence: number;
        documents: ReadonlyMap<string, CachedDocument>;
      }
    | undefined;
}
class TextKey extends Data.Class<{
  text: string;
  role: "user" | "assistant" | "plan";
  streaming: boolean;
  hasContext: boolean;
  cwd: string | undefined;
  skills: NonNullable<OrchestrationV2SearchThreadInput["skills"]>;
  theme: OrchestrationV2SearchThreadInput["theme"];
}> {}

function textKey(
  item: OrchestrationV2TurnItem,
  cwd: string | undefined,
  skills: TextKey["skills"],
  theme: TextKey["theme"],
) {
  return new TextKey({
    text:
      item.type === "proposed_plan"
        ? item.markdown
        : item.type === "user_message" || item.type === "assistant_message"
          ? item.text
          : "",
    role:
      item.type === "proposed_plan" ? "plan" : item.type === "user_message" ? "user" : "assistant",
    streaming: item.type === "assistant_message" && item.streaming,
    hasContext: item.type === "user_message" && item.context !== undefined,
    cwd,
    skills,
    theme,
  });
}

type ThreadFindTextModule = typeof import("@t3tools/shared/threadFindText");

// The Markdown pipeline is a large import graph that most boots never search.
const loadThreadFindText = Effect.promise(() => import("@t3tools/shared/threadFindText"));

function parseText(
  threadFindText: ThreadFindTextModule,
  key: TextKey,
  windowsDrivePaths: boolean,
  homeDirectory: string,
): readonly string[] {
  return key.role === "plan"
    ? threadFindText.searchablePlanSegments(
        key.text,
        key.cwd,
        key.theme,
        windowsDrivePaths,
        homeDirectory,
      )
    : (threadFindText.searchableMessageSegments(
        {
          role: key.role,
          text: key.text,
          streaming: key.streaming,
          context: key.hasContext ? { version: 1, records: [] } : undefined,
        },
        key.cwd,
        key.skills,
        key.theme,
        windowsDrivePaths,
        homeDirectory,
      ) ?? []);
}

function documentFor(row: OrchestrationV2ProjectedTurnItem, count: number): FindDocument {
  return {
    position: row.position,
    visibility: row.visibility,
    sourceThreadId: row.sourceThreadId,
    sourceItemId: row.sourceItemId,
    entryId:
      row.item.type === "user_message" || row.item.type === "assistant_message"
        ? row.item.messageId
        : row.item.id,
    runId: row.item.runId,
    count,
  };
}

function countSegments(segments: readonly string[], query: string) {
  return segments.reduce((sum, text) => sum + countThreadSearchOccurrences(text, query), 0);
}

const LARGE_TEXT_CAPACITY = 32;
/** Rows read at a time while looking for the first match, so it shows before the whole thread. */
const FIRST_MATCH_PAGE = 128;
const NEXT_MATCH_PAGE = 512;
/** A first match slower than this is reported, on the same budget as opening a thread. */
const SLOW_FIND_MS = 3_000;
/** Past this many item events since the cached scan, reading everything again is cheaper. */
const MAX_CHANGED_ITEMS = 5_000;
const RENDERED_SNAPSHOT_MAX_ROWS = 32_768;
// Segments may retain slices of their source text, so the budget includes both.
const RENDERED_SNAPSHOT_MAX_CHARS = 8_388_608;

function itemKey(row: Pick<FindRow, "sourceThreadId" | "sourceItemId">) {
  return `${row.sourceThreadId}\u0000${row.sourceItemId}`;
}

/** Keep rendered messages within the snapshot budget, in order. The rest are read again. */
function cacheRenderedDocuments(documents: Iterable<CachedDocument>) {
  const kept = new Map<string, CachedDocument>();
  let chars = 0;
  for (const document of documents) {
    if (kept.size >= RENDERED_SNAPSHOT_MAX_ROWS) break;
    const size = document.segments.reduce(
      (sum, text) => sum + text.length,
      document.sourceLength + (document.unparsed?.words.length ?? 0),
    );
    if (chars + size > RENDERED_SNAPSHOT_MAX_CHARS) continue;
    chars += size;
    kept.set(itemKey(document), document);
  }
  return kept;
}

/** Source characters counted in already rendered messages before other work gets a turn. */
const RENDERED_SCAN_BATCH_LENGTH = 65_536;

const WORD_CHARACTER = /[\p{L}\p{N}]/u;

/** How many letters and digits `a` and `b` share walking from `aAt` and `bAt`, skipping the rest. */
function sharedRun(a: string, aAt: number, b: string, bAt: number, step: 1 | -1): number {
  let shared = 0;
  for (;;) {
    while (a[aAt] !== undefined && !WORD_CHARACTER.test(a[aAt]!)) aAt += step;
    if (a[aAt] === undefined) return shared;
    while (b[bAt] !== undefined && !WORD_CHARACTER.test(b[bAt]!)) bAt += step;
    if (a[aAt] !== b[bAt]) return shared;
    shared++;
    aAt += step;
    bAt += step;
  }
}

/**
 * Where find starts in the start's entry. A search snippet is cut from the
 * message's source, which the rendered text differs from (markdown marks,
 * collapsed whitespace, paths shown as labels), so its hit is the rendered one
 * sharing the most letters and digits on both sides.
 */
function startOccurrence(
  segments: readonly string[],
  query: string,
  start: NonNullable<OrchestrationV2SearchThreadInput["start"]>,
): number {
  const { near } = start;
  if (!near) return start.occurrence;
  // Hits are numbered per segment, but a snippet reads on past a paragraph or heading.
  const whole = segments.join("\n");
  const symbolsOnly = !WORD_CHARACTER.test(query);
  let previousEnd = 0;
  let best = { occurrence: 0, shared: 0 };
  let occurrence = 0;
  let base = 0;
  for (const text of segments) {
    const lengths: number[] = [];
    const offsets = findThreadSearchOccurrences(text, query, lengths);
    for (const [index, offset] of offsets.entries()) {
      const at = base + offset;
      const end = at + lengths[index]!;
      const current = occurrence++;
      // Consecutive symbol hits with no letters or digits between them see the
      // same context on both sides. Score only the first, which wins the tie.
      if (symbolsOnly) {
        const sameContext = current > 0 && !WORD_CHARACTER.test(whole.slice(previousEnd, at));
        previousEnd = end;
        if (sameContext) continue;
      }
      const shared =
        sharedRun(near.before, near.before.length - 1, whole, at - 1, -1) +
        sharedRun(near.after, 0, whole, end, 1);
      if (shared > best.shared) best = { occurrence: current, shared };
    }
    base += text.length + 1;
  }
  return best.occurrence;
}

function selectMatch(
  documents: readonly FindDocument[],
  input: Pick<OrchestrationV2SearchThreadInput, "index" | "start" | "offset">,
) {
  const totalMatches = documents.reduce((sum, doc) => sum + doc.count, 0);
  let requestedIndex = input.index ?? 0;
  if (input.index === undefined && input.start) {
    const startIndex = documents.findIndex((doc) => doc.entryId === input.start?.entryId);
    if (startIndex >= 0) {
      requestedIndex =
        documents.slice(0, startIndex).reduce((sum, doc) => sum + doc.count, 0) +
        Math.min(input.start.occurrence, documents[startIndex]!.count);
      if (requestedIndex >= totalMatches) requestedIndex = 0;
    }
  }
  const activeIndex =
    input.index === undefined && totalMatches > 0
      ? (((requestedIndex + (input.offset ?? 0)) % totalMatches) + totalMatches) % totalMatches
      : Math.min(requestedIndex, Math.max(0, totalMatches - 1));
  let occurrence = activeIndex;
  for (const document of documents) {
    if (occurrence < document.count) return { totalMatches, activeIndex, document, occurrence };
    occurrence -= document.count;
  }
  return { totalMatches, activeIndex, document: null, occurrence: 0 };
}

function resultForSelection(
  selected: ReturnType<typeof selectMatch>,
  documents: readonly FindDocument[],
  snapshotSequence: number,
): OrchestrationV2SearchThreadResult {
  let startIndex = 0;
  const entries: Array<NonNullable<OrchestrationV2SearchThreadResult["navigation"]>[number]> = [];
  for (const { entryId, runId, count } of documents) {
    if (count === 0) continue;
    entries.push({ entryId, runId, count, startIndex });
    startIndex += count;
  }
  const selectedEntry = entries.findIndex((entry) => entry.entryId === selected.document?.entryId);
  const navigation =
    entries.length <= 17
      ? entries
      : Array.from(
          { length: 17 },
          (_, i) => entries[(selectedEntry + i - 8 + entries.length) % entries.length]!,
        );
  return {
    snapshotSequence,
    totalMatches: selected.totalMatches,
    activeIndex: selected.activeIndex,
    navigation,
    match:
      selected.document === null
        ? null
        : {
            entryId: selected.document.entryId,
            runId: selected.document.runId,
            occurrence: selected.occurrence,
          },
  };
}

export const makeThreadFind = Effect.fn("makeThreadFind")(function* (
  readIndex: (threadId: ThreadId) => Effect.Effect<
    readonly (Omit<FindRow, "position"> & {
      readonly item: Pick<OrchestrationV2TurnItem, "type" | "runId"> & {
        readonly messageId?: string | undefined;
      };
    })[],
    ProjectionStoreV2Error
  >,
) {
  const sql = yield* SqlClient.SqlClient;
  const reporting = Option.getOrElse(
    yield* Effect.serviceOption(ErrorReporting.ErrorReporting),
    () => ErrorReporting.disabled,
  );
  const fileSystem = Option.getOrUndefined(yield* Effect.serviceOption(FileSystem.FileSystem));
  const config = Option.getOrUndefined(yield* Effect.serviceOption(ServerConfig.ServerConfig));
  // Chat shows inline `C:\x` as code where this host cannot open drive paths; find matches that.
  // Without a spawner the capability is unknown, and chat links drive paths when it is unknown.
  const spawner = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner);
  const windowsDrivePaths = yield* Effect.cached(
    Option.match(spawner, {
      onNone: () => Effect.succeed(true),
      onSome: (service) =>
        opensWindowsDrivePaths().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, service),
        ),
    }),
  );
  // Chat expands `~/` against this home, so find's chip labels do too.
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const encodeCacheKey = Schema.encodeEffect(
    Schema.fromJsonString(
      Schema.Struct({
        threadId: ThreadId,
        cwd: Schema.optional(Schema.String),
        query: Schema.optional(Schema.String),
        skills: OrchestrationV2SearchThreadInput.fields.skills,
        theme: OrchestrationV2SearchThreadInput.fields.theme,
        noneSelectedLabel: OrchestrationV2SearchThreadInput.fields.noneSelectedLabel,
      }),
    ),
  );
  const encodeThreadIds = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(ThreadId)));
  const encodeSources = Schema.encodeEffect(
    Schema.fromJsonString(Schema.Array(Schema.Struct({ threadId: ThreadId, id: TurnItemId }))),
  );
  const decodeOutput = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
  const decodeItem = Schema.decodeUnknownEffect(Schema.fromJsonString(OrchestrationV2TurnItemJson));
  const isSnapshotError = Schema.is(
    Schema.Union([ProjectionStoreReadError, ProjectionStoreThreadNotFoundError]),
  );
  const load = Effect.fn("ThreadFind.load")(
    function* (threadId: ThreadId, rows: readonly FindRow[]) {
      if (rows.length === 0) return [];
      const sources = yield* encodeSources(
        rows.map((row) => ({ threadId: row.sourceThreadId, id: row.sourceItemId })),
      );
      const payloads = yield* sql<{
        thread_id: string;
        turn_item_id: string;
        payload_json: string;
        entry_id: string;
        run_id: OrchestrationV2TurnItem["runId"];
        item_type: OrchestrationV2TurnItem["type"];
        empty_text: number | null;
      }>`
      SELECT item.thread_id, item.turn_item_id, item.payload_json,
        COALESCE(json_extract(item.payload_json, '$.messageId'), item.turn_item_id) AS entry_id,
        json_extract(item.payload_json, '$.runId') AS run_id,
        json_extract(item.payload_json, '$.type') AS item_type,
        trim(json_extract(item.payload_json, '$.text'), ${JAVASCRIPT_TRIM_WHITESPACE}) = '' AS empty_text
      FROM orchestration_v2_projection_turn_items AS item
      JOIN json_each(${sources}) AS wanted
        ON item.thread_id = json_extract(wanted.value, '$.threadId')
          AND item.turn_item_id = json_extract(wanted.value, '$.id')
    `;
      const byThread = new Map<string, Map<string, (typeof payloads)[number]>>();
      for (const row of payloads) {
        let items = byThread.get(row.thread_id);
        if (!items) byThread.set(row.thread_id, (items = new Map()));
        items.set(row.turn_item_id, row);
      }
      return rows.flatMap((row): FindPayload[] => {
        const payload = byThread.get(row.sourceThreadId)?.get(row.sourceItemId);
        return payload === undefined
          ? []
          : [
              {
                ...row,
                payload: payload.payload_json,
                entryId: payload.entry_id,
                runId: payload.run_id,
                type: payload.item_type,
                emptyText: payload.empty_text === 1,
              },
            ];
      });
    },
    (effect, threadId) =>
      effect.pipe(Effect.mapError((cause) => new ProjectionStoreReadError({ threadId, cause }))),
  );
  const loadAll = Effect.fnUntraced(function* (threadId: ThreadId, rows: readonly FindRow[]) {
    const loaded: FindPayload[] = [];
    for (let start = 0; start < rows.length; start += 128) {
      loaded.push(...(yield* load(threadId, rows.slice(start, start + 128))));
    }
    return loaded;
  });
  const parse = (key: TextKey) =>
    Effect.zipWith(windowsDrivePaths, loadThreadFindText, (drivePaths, threadFindText) =>
      parseText(threadFindText, key, drivePaths, homeDirectory),
    );
  const makeTextCache = (capacity: number) => Cache.make({ capacity, lookup: parse });
  // Text keys are message content, so entries never go stale. Cache TTL only expires on access
  // and would keep the last searched threads forever. Each search borrows this for its whole
  // stream, and all of it is dropped once Find is idle.
  const findCaches = yield* RcRef.make({
    acquire: Effect.all({
      // Scans visit every message; a cache smaller than the thread churns without hits.
      text: makeTextCache(8192),
      // Bounded separately because each entry can hold a large body; typing reuses the parse.
      largeText: makeTextCache(LARGE_TEXT_CAPACITY),
      scans: Effect.sync((): CompletedScans => new Map()),
      rendered: Effect.sync((): RenderedSnapshot => ({ current: undefined })),
    }),
    idleTimeToLive: "10 minutes",
  });
  const snapshot = Effect.fn("ThreadFind.snapshot")(
    function* (
      input: OrchestrationV2SearchThreadInput,
      scans: CompletedScans,
      renderedSnapshot: RenderedSnapshot,
    ) {
      const { threadId, theme, noneSelectedLabel } = input;
      // The newest event of the thread and its fork sources identifies the snapshot. Reading it with
      // the thread answers a cached search in one round trip.
      const active = yield* sql<{ cwd: string | null; sequence: number }>`
      SELECT COALESCE(json_extract(t.payload_json, '$.worktreePath'), p.workspace_root) AS cwd, (
        WITH RECURSIVE source_threads(thread_id) AS (
          SELECT ${threadId}
          UNION
          SELECT json_extract(source.payload_json, '$.forkedFrom.threadId')
          FROM orchestration_v2_projection_threads source
          JOIN source_threads s ON s.thread_id = source.thread_id
          WHERE json_extract(source.payload_json, '$.forkedFrom.type') = 'run'
        )
        SELECT COALESCE(MAX(sequence), 0) FROM orchestration_events
        -- The planner otherwise walks every V2 event backwards from the newest,
        -- which takes seconds for a thread that has been idle a long time.
        INDEXED BY idx_orchestration_events_agent_stream_sequence
        WHERE application_event_version = 2 AND aggregate_kind = 'thread'
          AND stream_id IN (SELECT thread_id FROM source_threads)
      ) AS sequence
      FROM orchestration_v2_projection_threads t JOIN projection_projects p ON p.project_id = t.project_id
      WHERE t.thread_id = ${threadId} AND t.deleted_at IS NULL AND p.deleted_at IS NULL
    `;
      if (!active[0]) return yield* new ProjectionStoreThreadNotFoundError({ threadId });
      const { sequence } = active[0];
      const cwd = active[0].cwd ?? undefined;
      const cacheKey = yield* encodeCacheKey({
        threadId,
        cwd,
        query: input.query,
        skills: input.skills ?? [],
        ...(theme === undefined ? {} : { theme }),
        ...(noneSelectedLabel === undefined ? {} : { noneSelectedLabel }),
      });
      // Completed scans keep counts only; a snippet's hit is found in the rendered text.
      const cached = input.start?.near ? undefined : scans.get(cacheKey);
      if (cached?.sequence === sequence) {
        const selected = selectMatch(cached.documents, input);
        scans.delete(cacheKey);
        scans.set(cacheKey, cached);
        return { result: resultForSelection(selected, cached.documents, cached.sequence) };
      }
      const documentKey = yield* encodeCacheKey({
        threadId,
        cwd,
        skills: input.skills ?? [],
        ...(theme === undefined ? {} : { theme }),
        ...(noneSelectedLabel === undefined ? {} : { noneSelectedLabel }),
      });
      const index = yield* readIndex(threadId);
      const sourceThreadIds = [...new Set([threadId, ...index.map((row) => row.sourceThreadId)])];
      // Only fetch output for likely visuals. The full payload can include the entire HTML source.
      const renders = yield* sql<{
        thread_id: ThreadId;
        turn_item_id: TurnItemId;
        run_id: FindDocument["runId"];
        toolName: string;
        output: string | null;
      }>`
        SELECT thread_id, turn_item_id, run_id,
          json_extract(payload_json, '$.toolName') AS toolName,
          payload_json -> '$.output' AS output
        FROM orchestration_v2_projection_turn_items
        -- The flag follows payload_json in the row, so it is tested in the covering index.
        WHERE rowid IN (
          SELECT rowid FROM orchestration_v2_projection_turn_items
            INDEXED BY orchestration_v2_projection_turn_items_window_ordinal_idx
          WHERE thread_id IN (SELECT value FROM json_each(${yield* encodeThreadIds(sourceThreadIds)}))
            AND inline_work_output >= 0 AND inline_work_output = 1
            AND type = 'dynamic_tool' AND status = 'completed'
        )
          AND (instr(toolName, 'html_render') > 0 OR toolName = 'execute')
      `;
      const byId = new Map(renders.map((render) => [render.turn_item_id, render]));
      const visuals = renders.length
        ? index.flatMap((row, position) => {
            const render = byId.get(row.sourceItemId);
            return render?.thread_id === row.sourceThreadId
              ? [{ ...render, position, visibility: row.visibility }]
              : [];
          })
        : [];
      const held = renderedSnapshot.current;
      let reusable = held?.key === documentKey ? held.documents : undefined;
      if (reusable && held && held.sequence !== sequence) {
        // Only an item event changes a message's text. Removed items leave the index.
        const changed = yield* sql<{ thread_id: ThreadId; id: TurnItemId }>`
          SELECT stream_id AS thread_id, json_extract(payload_json, '$.id') AS id
          FROM orchestration_events INDEXED BY idx_orchestration_events_agent_stream_sequence
          WHERE application_event_version = 2 AND aggregate_kind = 'thread'
            AND stream_id IN (SELECT value FROM json_each(${yield* encodeThreadIds(sourceThreadIds)}))
            AND sequence > ${held.sequence} AND event_type = 'turn-item.updated'
          LIMIT ${MAX_CHANGED_ITEMS + 1}
        `;
        if (changed.length > MAX_CHANGED_ITEMS) reusable = undefined;
        else {
          const current = new Map(reusable);
          for (const { thread_id, id } of changed) {
            current.delete(itemKey({ sourceThreadId: thread_id, sourceItemId: id }));
          }
          reusable = current;
        }
      }
      const slots: Array<UnreadSlot | CachedDocument> = [];
      const cardRows: FindRow[] = [];
      const toolRows: Array<
        FindRow & { readonly runId: NonNullable<OrchestrationV2TurnItem["runId"]> }
      > = [];
      const compactedRunIds = new Set<OrchestrationV2TurnItem["runId"]>();
      for (const [
        position,
        { visibility, sourceThreadId, sourceItemId, item },
      ] of index.entries()) {
        const row = { position, visibility, sourceThreadId, sourceItemId };
        if (item.type === "compaction" && item.runId !== null) compactedRunIds.add(item.runId);
        if (item.type === "dynamic_tool" && item.runId !== null)
          toolRows.push({ ...row, runId: item.runId });
        if (
          item.type !== "user_message" &&
          item.type !== "assistant_message" &&
          item.type !== "proposed_plan" &&
          item.type !== "user_input_request"
        )
          continue;
        if (item.type === "user_input_request") cardRows.push(row);
        const cached = reusable?.get(itemKey(row));
        slots.push(
          cached
            ? { ...cached, position, visibility }
            : {
                ...row,
                type: item.type,
                entryId: item.messageId ?? sourceItemId,
                runId: item.runId,
              },
        );
      }
      return {
        slots,
        cards: yield* loadAll(threadId, cardRows),
        toolRows,
        visuals,
        compactedRunIds,
        cwd,
        sequence,
        cacheKey,
        documentKey,
      };
    },
    (effect) => sql.withTransaction(effect).pipe(NodeSqliteClient.readOnly),
    (effect, input) =>
      effect.pipe(
        Effect.mapError((cause) =>
          isSnapshotError(cause)
            ? cause
            : new ProjectionStoreReadError({ threadId: input.threadId, cause }),
        ),
      ),
  );
  const searchResults = (input: OrchestrationV2SearchThreadInput) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const { scans, rendered: renderedSnapshot, ...textCache } = yield* RcRef.get(findCaches);
        // Release SQLite before decoding and parsing. Both frames describe one snapshot.
        const data = yield* snapshot(input, scans, renderedSnapshot);
        if (data.result) return Stream.succeed(data.result);
        const { cwd, sequence, cacheKey, documentKey } = data;
        // Each page is its own short read, so a long thread does not hold SQLite while parsing.
        const readPage = (rows: readonly FindRow[]) =>
          sql.withTransaction(loadAll(input.threadId, rows)).pipe(
            NodeSqliteClient.readOnly,
            Effect.mapError((cause) =>
              isSnapshotError(cause)
                ? cause
                : new ProjectionStoreReadError({ threadId: input.threadId, cause }),
            ),
          );
        const decode = (row: FindPayload) =>
          decodeItem(row.payload).pipe(
            Effect.map((item) => ({ ...row, item })),
            Effect.mapError(
              (cause) => new ProjectionStoreReadError({ threadId: input.threadId, cause }),
            ),
          );
        // An answered question card shows its questions and answers, including an answer sent
        // during the same run, which must not match again as its own message.
        const foldedAnswerRunIds = new Map<string, OrchestrationV2TurnItem["runId"]>();
        const answeredCards = new Map<number, RenderedDocument>();
        for (const payload of data.cards ?? []) {
          const decoded = yield* decode(payload);
          const { item } = decoded;
          if (item.type !== "user_input_request" || !item.questionAnswer) continue;
          foldedAnswerRunIds.set(`async-answer:${item.questionAnswer.requestId}`, item.runId);
          // The timeline replaces an answered Claude resume prompt with its run's compaction.
          if (
            item.runId !== null &&
            data.compactedRunIds?.has(item.runId) &&
            claudeResumeCompactionAge(item.questionAnswer) !== null
          )
            continue;
          // The web card shows only the stored question text, and its translated label for an
          // empty optional choice, which older clients do not send.
          const questionTextById = item.questionAnswer.questionTextById;
          const segments = questionAnswerEntries(item.questionAnswer, item.questions).flatMap(
            (entry) =>
              [
                questionTextById?.[entry.id],
                entry.noneSelected ? (input.noneSelectedLabel ?? "None selected") : entry.text,
              ].filter((text): text is string => Boolean(text)),
          );
          answeredCards.set(payload.position, {
            ...documentFor(decoded, 0),
            segments,
            sourceLength: segments.reduce((sum, text) => sum + text.length, 0),
          });
        }
        const slots: Slot[] = (data.slots ?? []).filter(
          (row) =>
            (row.type !== "user_input_request" || answeredCards.has(row.position)) &&
            !(row.type === "user_message" && foldedAnswerRunIds.get(row.entryId) === row.runId),
        );
        if (fileSystem && config && data.visuals?.length) {
          for (const visual of data.visuals) {
            const page = htmlRenderFromToolItem({
              toolName: visual.toolName,
              output: Option.getOrUndefined(decodeOutput(visual.output)),
            });
            if (!page) continue;
            const path = resolveAttachmentPathById({
              attachmentsDir: config.attachmentsDir,
              attachmentId: page.attachmentId,
            });
            if (!path?.endsWith(".html")) continue;
            const text = yield* fileSystem
              .readFileString(extractedTextPath(path))
              .pipe(Effect.orElseSucceed(() => ""));
            if (!text) continue;
            slots.push({
              position: visual.position,
              visibility: visual.visibility,
              sourceThreadId: visual.thread_id,
              sourceItemId: visual.turn_item_id,
              entryId: visual.turn_item_id,
              runId: visual.run_id,
              visual: true,
              segments: [text],
              sourceLength: text.length,
            });
          }
          slots.sort((a, b) => a.position - b.position);
        }
        type Document = FindDocument &
          RenderedDocument & {
            readonly type?: OrchestrationV2TurnItem["type"];
            readonly emptyText?: boolean;
          };
        const documents = new Map<number, Document>();
        const loaded = new Map<number, FindPayload>();
        const embeddedResultRunIds = new Set<OrchestrationV2TurnItem["runId"]>();
        const unread = (rows: readonly Slot[]) =>
          rows.filter(
            (row) =>
              !("segments" in row) &&
              !answeredCards.has(row.position) &&
              !loaded.has(row.position) &&
              !documents.has(row.position),
          );
        const read = Effect.fnUntraced(function* (rows: readonly Slot[]) {
          const wanted = unread(rows);
          if (wanted.length === 0) return;
          for (const payload of yield* readPage(wanted)) loaded.set(payload.position, payload);
        });
        // Large bodies this scan resolved; the first LARGE_TEXT_CAPACITY are the ones it holds in
        // the LRU. Caching more would evict one the next keystroke's scan needs first, so every
        // lookup would miss; the rest are parsed once per scan instead.
        const largeSeen = MutableHashMap.empty<TextKey, readonly string[]>();
        const largeSegments = Effect.fnUntraced(function* (key: TextKey) {
          const seen = MutableHashMap.get(largeSeen, key);
          if (Option.isSome(seen)) return seen.value;
          const held = yield* Cache.getOption(textCache.largeText, key);
          const segments = Option.isSome(held)
            ? held.value
            : MutableHashMap.size(largeSeen) >= LARGE_TEXT_CAPACITY
              ? yield* parse(key)
              : yield* Cache.get(textCache.largeText, key);
          MutableHashMap.set(largeSeen, key, segments);
          return segments;
        });
        const { threadFindSourceFilter, threadFindSourceWords } = yield* loadThreadFindText;
        const canShowQuery = threadFindSourceFilter(input.query, [cwd, homeDirectory]);
        // Parsing Markdown is most of a first search, so skip text that cannot show the query.
        const render = Effect.fnUntraced(function* (
          entry: Omit<FindDocument, "count">,
          key: TextKey,
          knownWords?: string,
        ) {
          const sourceLength = key.text.length;
          const words =
            knownWords ??
            // The plain text often has the query already, which is cheaper to see.
            (key.role === "plan" || canShowQuery(key.text.toLowerCase())
              ? undefined
              : threadFindSourceWords(
                  {
                    role: key.role === "user" ? "user" : "assistant",
                    text: key.text,
                    context: key.hasContext ? { version: 1, records: [] } : undefined,
                  },
                  key.skills,
                ));
          if (words !== undefined && !canShowQuery(words))
            return { ...entry, segments: [], sourceLength, unparsed: { key, words } };
          const segments =
            sourceLength <= 32_768
              ? yield* Cache.get(textCache.text, key)
              : yield* largeSegments(key);
          return { ...entry, segments, sourceLength };
        });
        let scannedLength = 0;
        const count = Effect.fnUntraced(function* (row: Slot) {
          const cached = documents.get(row.position);
          if (cached) return cached;
          let rendered: Omit<Document, "count">;
          const card = "segments" in row ? undefined : answeredCards.get(row.position);
          const payload = loaded.get(row.position);
          if ("segments" in row) {
            const { unparsed, ...entry } = row;
            rendered = unparsed ? yield* render(entry, unparsed.key, unparsed.words) : row;
          } else if (card) {
            rendered = card;
          } else if (payload === undefined) {
            // Removed after the index was read.
            rendered = { ...row, segments: [], sourceLength: 0, emptyText: true };
          } else {
            const decoded = yield* decode(payload);
            const key = textKey(decoded.item, cwd, input.skills ?? [], input.theme);
            const { count: _count, ...entry } = documentFor(decoded, 0);
            rendered =
              decoded.item.type === "assistant_message" &&
              payload.emptyText &&
              embeddedResultRunIds.has(decoded.item.runId)
                ? { ...entry, segments: [], sourceLength: key.text.length }
                : yield* render(entry, key);
            rendered = { ...rendered, type: decoded.item.type, emptyText: payload.emptyText };
          }
          const hits = countSegments(rendered.segments, input.query);
          const document = {
            ...rendered,
            count: rendered.visual ? Math.min(1, hits) : hits,
          };
          documents.set(row.position, document);
          // Parsing a message can be slow; counting in rendered text is not, so it yields per batch.
          scannedLength += rendered.sourceLength;
          const parsed =
            rendered.unparsed === undefined && (!("segments" in row) || row.unparsed !== undefined);
          if (parsed || scannedLength >= RENDERED_SCAN_BATCH_LENGTH) {
            scannedLength = 0;
            yield* Effect.yieldNow;
          }
          return document;
        });
        const finish = Effect.gen(function* () {
          yield* read(slots);
          // Only runs with an empty reply can hide its fallback, so other tool payloads stay unread.
          const emptyReplyRunIds = new Set(
            [...loaded.values()].flatMap((row) =>
              row.type === "assistant_message" && row.emptyText && row.runId !== null
                ? [row.runId]
                : [],
            ),
          );
          // The timeline hides an empty reply's fallback when its run shows an HTML render or MCP app.
          const toolRows = (data.toolRows ?? []).filter((row) => emptyReplyRunIds.has(row.runId));
          for (const payload of yield* readPage(toolRows)) {
            const { item } = yield* decode(payload);
            if (
              item.type === "dynamic_tool" &&
              ((item.status === "completed" && htmlRenderFromToolItem(item)) ||
                mcpAppFromToolItem(item))
            )
              embeddedResultRunIds.add(item.runId);
          }
          for (const row of slots) yield* count(row);
          const ordered = slots.map((row) => documents.get(row.position)!);
          renderedSnapshot.current = {
            key: documentKey,
            sequence,
            // Cards, visuals and empty reply fallbacks depend on other rows in the snapshot.
            documents: cacheRenderedDocuments(
              ordered.flatMap(({ count: _count, emptyText, type, visual, ...document }) =>
                type === undefined || type === "user_input_request" || emptyText || visual
                  ? []
                  : [{ ...document, type }],
              ),
            ),
          };
          scans.delete(cacheKey);
          scans.set(cacheKey, {
            sequence,
            documents: ordered.map(
              ({
                segments: _segments,
                sourceLength: _sourceLength,
                type: _type,
                emptyText: _emptyText,
                unparsed: _unparsed,
                ...document
              }) => document,
            ),
          });
          if (scans.size > 8) {
            const oldest = scans.keys().next().value;
            if (oldest !== undefined) scans.delete(oldest);
          }
          const { start } = input;
          const startDocument = start?.near && ordered.find((doc) => doc.entryId === start.entryId);
          const from = startDocument
            ? {
                ...input,
                start: {
                  entryId: start.entryId,
                  occurrence: startOccurrence(startDocument.segments, input.query, start),
                },
              }
            : input;
          return resultForSelection(selectMatch(ordered, from), ordered, sequence);
        });
        if (input.index !== undefined || (input.offset ?? 0) !== 0)
          return Stream.fromEffect(finish);
        const anchor = Math.max(
          0,
          slots.findIndex((row) => row.entryId === input.start?.entryId),
        );
        const order = [...slots.slice(anchor), ...slots.slice(0, anchor)];
        let pageEnd = 0;
        for (const [step, row] of order.entries()) {
          if (step === pageEnd) {
            pageEnd += step === 0 ? FIRST_MATCH_PAGE : NEXT_MATCH_PAGE;
            yield* read(order.slice(step, pageEnd));
          }
          // Whether an empty reply's fallback shows depends on its whole run; finish decides that.
          const payload = loaded.get(row.position);
          if (payload?.emptyText && payload.type === "assistant_message") break;
          const document = yield* count(row);
          const occurrence =
            step === 0 && row.entryId === input.start?.entryId
              ? Math.min(
                  startOccurrence(document.segments, input.query, input.start),
                  document.count,
                )
              : 0;
          if (occurrence >= document.count) continue;
          const first: OrchestrationV2SearchThreadResult = {
            complete: false,
            snapshotSequence: sequence,
            totalMatches: 1,
            activeIndex: 0,
            match: { entryId: document.entryId, runId: document.runId, occurrence },
          };
          return Stream.concat(Stream.succeed(first), Stream.fromEffect(finish));
        }
        return Stream.fromEffect(finish);
      }),
    );
  // Reports a slow wait for the first result, which is what the user sees.
  const searchThreadStream = (input: OrchestrationV2SearchThreadInput) =>
    Stream.unwrap(
      Effect.map(Clock.currentTimeMillis, (startedAt) => {
        let waiting = true;
        return searchResults(input).pipe(
          Stream.tap(() =>
            Effect.map(Clock.currentTimeMillis, (now) => {
              if (!waiting) return;
              waiting = false;
              const elapsed = now - startedAt;
              if (elapsed <= SLOW_FIND_MS) return;
              reporting.report({
                kind: "thread-find-slow",
                level: "warning",
                message: `Find in Thread took ${Math.round(elapsed / 1000)} s to show a result`,
                fingerprint: ["thread-find-slow"],
              });
            }),
          ),
        );
      }),
    );
  return {
    searchThreadStream,
    searchThread: (input: OrchestrationV2SearchThreadInput) =>
      searchThreadStream(input).pipe(
        Stream.runCollect,
        Effect.map((results) => results[results.length - 1]!),
      ),
  };
});
