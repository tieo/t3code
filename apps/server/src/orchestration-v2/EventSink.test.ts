import { assert, it } from "@effect/vitest";
import {
  CommandId,
  TurnItemId,
  MessageId,
  EventId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as OpenItems from "../openItems/OpenItems.ts";
import { extractAgenda, extractionLimit } from "../agenda/Extraction.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";

import * as SqlClient from "effect/sql/SqlClient";
import { captureAgendaSource } from "../agenda/Intake.ts";
import { createAttachmentId } from "../attachmentStore.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import { planProjectCommand } from "./ProjectCommands.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const services = EventSink.layer.pipe(
  Layer.provideMerge(
    Layer.merge(
      EventStore.layer,
      ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
    ),
  ),
);
const layer = services.pipe(Layer.provideMerge(Sqlite.layerMemory));

it.effect("rejects a planned fork whose source was deleted before it committed", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const sourceId = ThreadId.make("fork-source");
    const targetId = ThreadId.make("fork-target");
    const providerInstanceId = ProviderInstanceId.make("codex");
    const source: OrchestrationV2AppThread = {
      id: sourceId,
      projectId: ProjectId.make("project"),
      title: "Source",
      createdBy: "user",
      creationSource: "web",
      providerInstanceId,
      modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { rootThreadId: sourceId, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      deletedAt: null,
      settledOverride: null,
      settledAt: null,
      snoozedUntil: null,
      snoozedAt: null,
      lastVisitedAt: null,
    };
    yield* sink.write({
      events: [
        {
          id: EventId.make("source-created"),
          type: "thread.created",
          threadId: sourceId,
          occurredAt: now,
          payload: source,
        },
      ],
    });
    const plannedFork = {
      commandId: CommandId.make("fork"),
      commandType: "thread.fork",
      threadId: targetId,
      acceptedAt: now,
      effects: [],
      events: [
        {
          id: EventId.make("fork-created"),
          type: "thread.created" as const,
          threadId: targetId,
          occurredAt: now,
          payload: {
            ...source,
            id: targetId,
            forkedFrom: { type: "run" as const, threadId: sourceId, runId: RunId.make("run") },
          },
        },
      ],
    };
    yield* sink.write({
      events: [
        {
          id: EventId.make("source-deleted"),
          type: "thread.deleted",
          threadId: sourceId,
          occurredAt: now,
          payload: { ...source, deletedAt: now },
        },
      ],
    });
    const rejected = yield* sink.commitCommand(plannedFork);
    assert.equal(rejected.receipt.status, "rejected");
    assert.isFalse(rejected.committed);
    const replayed = yield* sink.commitCommand(plannedFork);
    assert.deepEqual(replayed.receipt, rejected.receipt);
    assert.isFalse(replayed.committed);
    const missing = yield* projections.getThread(targetId).pipe(Effect.flip);
    assert.instanceOf(missing, ProjectionStore.ProjectionStoreThreadNotFoundError);
  }).pipe(Effect.provide(layer)),
);

it.effect("keeps usage reported after a turn settled over the run's older snapshots", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const settledAt = yield* DateTime.now;
    const threadId = ThreadId.make("late-usage-thread");
    const providerInstanceId = ProviderInstanceId.make("acp");
    const driver = ProviderDriverKind.make("acp");
    const providerThread: OrchestrationV2ProviderThread = {
      id: ProviderThreadId.make("late-usage-provider-thread"),
      driver,
      providerInstanceId,
      providerSessionId: null,
      appThreadId: threadId,
      ownerNodeId: null,
      nativeThreadRef: null,
      nativeConversationHeadRef: null,
      status: "active",
      firstRunOrdinal: 1,
      lastRunOrdinal: 1,
      handoffIds: [],
      forkedFrom: null,
      contextUsage: { usedTokens: 22_468 },
      nativeMetadata: null,
      createdAt: settledAt,
      updatedAt: settledAt,
    };
    const runId = RunId.make("late-usage-run");
    const providerThreadUpdate = (
      id: string,
      payload: OrchestrationV2ProviderThread,
      fromRun: boolean,
    ): OrchestrationV2DomainEvent => ({
      id: EventId.make(id),
      type: "provider-thread.updated",
      threadId,
      ...(fromRun ? { runId } : {}),
      driver,
      providerInstanceId,
      occurredAt: payload.updatedAt,
      payload,
    });
    yield* sink.write({
      events: [
        {
          id: EventId.make("late-usage-thread-created"),
          type: "thread.created",
          threadId,
          occurredAt: settledAt,
          payload: {
            id: threadId,
            projectId: ProjectId.make("project"),
            title: "Late usage",
            createdBy: "user",
            creationSource: "web",
            providerInstanceId,
            modelSelection: { instanceId: providerInstanceId, model: "kimi" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
            forkedFrom: null,
            createdAt: settledAt,
            updatedAt: settledAt,
            archivedAt: null,
            deletedAt: null,
            settledOverride: null,
            settledAt: null,
            snoozedUntil: null,
            snoozedAt: null,
            lastVisitedAt: null,
          },
        },
      ],
    });
    const at = (milliseconds: number) => DateTime.add(settledAt, { milliseconds });
    // The run snapshots the thread while active (t=0) and at its close (t=10), both with
    // 22,468 tokens; the agent reports 22,521 at t=11; the run settles at t=15.
    const runTurn = (name: string) => {
      const thread = { ...providerThread, id: ProviderThreadId.make(name) };
      const write = (id: string, payload: OrchestrationV2ProviderThread, fromRun: boolean) =>
        sink.write({ events: [providerThreadUpdate(`${name}-${id}`, payload, fromRun)] });
      return {
        report: write(
          "report",
          { ...thread, status: "idle", contextUsage: { usedTokens: 22_521 }, updatedAt: at(11) },
          false,
        ),
        active: write("active", thread, true),
        closing: write("closing", { ...thread, updatedAt: at(10) }, true),
        settle: sink.writeWithEffects({
          keepStoredContextUsage: true,
          effects: [],
          events: [
            providerThreadUpdate(
              `${name}-settled`,
              { ...thread, status: "idle", updatedAt: at(15) },
              false,
            ),
          ],
        }),
        storedUsage: projections
          .getThreadRecords(threadId, ["providerThreads"])
          .pipe(
            Effect.map(
              ({ providerThreads }) =>
                providerThreads.find((candidate) => candidate.id === thread.id)?.contextUsage
                  ?.usedTokens,
            ),
          ),
      };
    };

    // The report is stored while the run's snapshots are still queued.
    const reportFirst = runTurn("report-first");
    yield* reportFirst.report;
    yield* reportFirst.active;
    yield* reportFirst.closing;
    yield* reportFirst.settle;
    assert.equal(yield* reportFirst.storedUsage, 22_521);

    // The run settles before the report is stored.
    const reportLast = runTurn("report-last");
    yield* reportLast.active;
    yield* reportLast.closing;
    yield* reportLast.settle;
    yield* reportLast.report;
    assert.equal(yield* reportLast.storedUsage, 22_521);

    // A compaction resets usage in the closing snapshot, in the same tick as the run's last update.
    const compacted = runTurn("compacted");
    yield* compacted.closing;
    yield* sink.write({
      events: [
        providerThreadUpdate(
          "compacted-reset",
          {
            ...providerThread,
            id: ProviderThreadId.make("compacted"),
            contextUsage: null,
            updatedAt: at(10),
          },
          true,
        ),
      ],
    });
    yield* compacted.settle;
    assert.isUndefined(yield* compacted.storedUsage);
  }).pipe(Effect.provide(layer)),
);

it.effect("skips a project command's pre-commit write when a thread command owns its id", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const commandId = CommandId.make("shared-command");
    yield* sink.commitRejectedCommand({
      commandId,
      threadId: ThreadId.make("thread"),
      commandType: "thread.archive",
      rejectedAt: now,
      error: "rejected",
    });
    const projectId = ProjectId.make("project");
    const planned = planProjectCommand({
      command: { type: "project.create", commandId, projectId, title: "P", workspaceRoot: "/p" },
      state: { project: undefined, workspaceOwner: undefined },
      eventId: EventId.make("project-created"),
      now,
    });
    assert.isTrue(Result.isSuccess(planned));
    if (!Result.isSuccess(planned)) return;
    let wrote = false;
    yield* sink
      .commitProjectCommand({
        commandId,
        projectId,
        commandType: "project.create",
        acceptedAt: now,
        event: planned.success,
        beforeCommit: Effect.sync(() => {
          wrote = true;
        }),
      })
      .pipe(Effect.flip);
    assert.isFalse(wrote);
  }).pipe(Effect.provide(layer)),
);

it.effect("drops a turn-end cancellation of a question answered after the terminal read it", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("question-race");
    const providerInstanceId = ProviderInstanceId.make("codex");
    const providerTurnId = ProviderTurnId.make("provider-turn:question-race");
    const providerThreadId = ProviderThreadId.make("provider-thread:question-race");
    const nodeId = NodeId.make("node:question-race");
    const request: OrchestrationV2RuntimeRequest = {
      id: RuntimeRequestId.make("request:question-race"),
      nodeId,
      providerTurnId,
      nativeRequestRef: null,
      kind: "user_input",
      status: "pending",
      responseCapability: {
        type: "live",
        providerSessionId: ProviderSessionId.make("provider-session:question-race"),
      },
      createdAt: now,
      resolvedAt: null,
    };
    const node: OrchestrationV2ExecutionNode = {
      id: nodeId,
      threadId,
      runId: null,
      parentNodeId: null,
      rootNodeId: nodeId,
      kind: "user_input_request",
      status: "waiting",
      countsForRun: false,
      providerThreadId,
      providerTurnId,
      nativeItemRef: null,
      runtimeRequestId: request.id,
      checkpointScopeId: null,
      startedAt: now,
      completedAt: null,
    };
    const item: OrchestrationV2TurnItem = {
      id: TurnItemId.make("item:question-race"),
      threadId,
      runId: null,
      nodeId,
      providerThreadId,
      providerTurnId,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "waiting",
      title: "Which option?",
      startedAt: now,
      completedAt: null,
      updatedAt: now,
      type: "user_input_request",
      requestId: request.id,
      questions: [],
    };
    let eventSeq = 0;
    const events = (
      payloads: ReadonlyArray<
        | {
            readonly type: "runtime-request.updated";
            readonly payload: OrchestrationV2RuntimeRequest;
          }
        | { readonly type: "node.updated"; readonly payload: OrchestrationV2ExecutionNode }
        | { readonly type: "turn-item.updated"; readonly payload: OrchestrationV2TurnItem }
      >,
    ): Array<OrchestrationV2DomainEvent> =>
      payloads.map((entry) => ({
        ...entry,
        id: EventId.make(`question-race:${++eventSeq}`),
        threadId,
        occurredAt: now,
      }));
    const question = (status: {
      readonly request: OrchestrationV2RuntimeRequest["status"];
      readonly node: OrchestrationV2ExecutionNode["status"];
      readonly item: OrchestrationV2TurnItem["status"];
    }) =>
      events([
        {
          type: "runtime-request.updated",
          payload: {
            ...request,
            status: status.request,
            resolvedAt: status.request === "pending" ? null : now,
          },
        },
        {
          type: "node.updated",
          payload: {
            ...node,
            status: status.node,
            completedAt: status.node === "waiting" ? null : now,
          },
        },
        {
          type: "turn-item.updated",
          payload: {
            ...item,
            status: status.item,
            completedAt: status.item === "waiting" ? null : now,
          },
        },
      ]);
    const thread: OrchestrationV2AppThread = {
      id: threadId,
      projectId: ProjectId.make("project"),
      title: "Question race",
      createdBy: "user",
      creationSource: "web",
      providerInstanceId,
      modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      deletedAt: null,
      settledOverride: null,
      settledAt: null,
      snoozedUntil: null,
      snoozedAt: null,
      lastVisitedAt: null,
    };
    yield* sink.write({
      events: [
        {
          id: EventId.make("question-race:thread"),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: thread,
        },
        ...question({ request: "pending", node: "waiting", item: "waiting" }),
      ],
    });
    // The turn's terminal read the question as pending, then the user's answer committed first.
    const staleCancellation = question({
      request: "cancelled",
      node: "cancelled",
      item: "cancelled",
    });
    yield* sink.write({
      events: question({ request: "resolved", node: "completed", item: "completed" }),
    });
    const stored = yield* sink.write({
      guardPendingUserInputCancellations: true,
      events: staleCancellation,
    });
    assert.deepEqual(stored, []);
    const projection = yield* projections.getThreadProjection(threadId);
    assert.equal(
      projection.runtimeRequests.find((entry) => entry.id === request.id)?.status,
      "resolved",
    );
    assert.equal(projection.nodes.find((entry) => entry.id === nodeId)?.status, "completed");
    assert.equal(projection.turnItems.find((entry) => entry.id === item.id)?.status, "completed");
  }).pipe(Effect.provide(layer)),
);
it.effect(
  "Agenda checkpoints human requests and assistant candidates without copying transcripts or treating automation as human",
  () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("agenda-intake");
      const time = yield* DateTime.now;
      const write = (
        id: string,
        message: string,
        role: "user" | "assistant",
        creationSource: "web" | "server" | "provider",
        streaming = false,
        text = "A private draft",
      ) =>
        sink.write({
          events: [
            {
              id: EventId.make(id),
              type: "message.updated",
              threadId,
              occurredAt: time,
              payload: {
                id: MessageId.make(message),
                threadId,
                role,
                creationSource,
                createdBy: role === "user" ? "user" : "agent",
                text,
                nodeId: null,
                runId: RunId.make("fixture-run"),
                attachments: [],
                streaming,
                createdAt: time,
                updatedAt: time,
              },
            },
          ],
        });
      yield* write("auto", "auto", "user", "server");
      const [prior] = yield* write(
        "human",
        "ask",
        "user",
        "web",
        false,
        "Ok, figure out the export. I don’t want uploads.",
      );
      yield* write("stream", "promise", "assistant", "provider", true);
      const read = () => sql`SELECT message_id,role,sequence FROM agenda_intake ORDER BY sequence`;
      assert.lengthOf(yield* read(), 1);
      const candidates = () =>
        sql`SELECT message_id,kind,start_offset,end_offset FROM agenda_candidates WHERE thread_id=${threadId} ORDER BY sequence,start_offset`;
      assert.deepStrictEqual(
        (yield* candidates()).map((c) => c.kind),
        ["request", "instruction"],
      );
      const [promise] = yield* write(
        "final",
        "promise",
        "assistant",
        "provider",
        false,
        "The build passed. Now verify the export.",
      );
      assert.deepStrictEqual(
        (yield* candidates()).map((c) => c.kind),
        ["request", "instruction", "promise"],
      );
      assert.lengthOf(yield* sql`SELECT * FROM agenda_link_suggestions`, 1);
      yield* captureAgendaSource(sql, promise!);
      assert.lengthOf(yield* candidates(), 3);
      const [latest] = yield* write("correction", "ask", "user", "web");
      yield* captureAgendaSource(sql, prior!);
      assert.deepStrictEqual(
        (yield* candidates()).map((c) => c.kind),
        ["promise"],
      );
      assert.lengthOf(yield* sql`SELECT * FROM agenda_link_suggestions`, 0);
      const rows = yield* read();
      assert.deepStrictEqual(
        rows.map((row) => row.message_id),
        ["promise", "ask"],
      );
      assert.strictEqual(rows[1]?.sequence, latest?.sequence);
      const [checkpoint] =
        yield* sql`SELECT first_sequence,last_sequence FROM agenda_checkpoint a JOIN orchestration_v2_projection_metadata p ON p.projection_name=a.source`;
      assert.strictEqual(checkpoint?.last_sequence, latest?.sequence);
      const [removed] = yield* sink.write({
        events: [
          {
            id: EventId.make("remove"),
            type: "transcript.edited",
            threadId,
            occurredAt: time,
            payload: {
              id: "edit",
              threadId,
              editedAt: DateTime.formatIso(time),
              edited: 0,
              inserted: 0,
              deleted: 1,
              unmatched: 0,
              copies: [],
              deletedTurnItemIds: [],
              deletedMessageIds: [MessageId.make("promise")],
            },
          },
        ],
      });
      yield* captureAgendaSource(sql, promise!);
      assert.lengthOf(yield* candidates(), 0);
      const [progress] =
        yield* sql`SELECT last_sequence,processed FROM agenda_extraction_progress WHERE thread_id=${threadId}`;
      assert.strictEqual(progress?.last_sequence, removed?.sequence);
      assert.strictEqual(progress?.processed, 3);
      yield* write("first", "first", "user", "web", false, "Fix the parser.");
      yield* write("second", "second", "user", "web", false, "Run both suites.");
      yield* write("third", "third", "assistant", "provider", false, "I will test it.");
      assert.lengthOf(yield* sql`SELECT * FROM agenda_link_suggestions`, 0);
      if (prior?.event.type !== "message.updated") return assert.fail("Missing source");
      const other = ThreadId.make("unrelated");
      const source = prior.event;
      const detached = {
        ...source,
        threadId: other,
        id: EventId.make("detached"),
        payload: { ...source.payload, threadId: other, id: MessageId.make("detached") },
      };
      yield* captureAgendaSource(sql, { ...prior, event: detached, sequence: 0 });
      assert.lengthOf(
        yield* sql`SELECT * FROM agenda_extraction_progress WHERE thread_id=${other}`,
        0,
      );
      yield* sink.write({ events: [detached] });
      assert.lengthOf(yield* sql`SELECT * FROM agenda_link_suggestions`, 0);
      yield* sink.write({
        events: [
          {
            ...detached,
            id: EventId.make("automated"),
            payload: { ...detached.payload, idleCompaction: "onReturn" },
          },
        ],
      });
      assert.lengthOf(yield* sql`SELECT * FROM agenda_intake WHERE thread_id=${other}`, 0);
    }).pipe(Effect.provide(layer)),
);

it.effect("Agenda binds only this thread's visuals between two decisions in the same run", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const sql = yield* SqlClient.SqlClient;
    const threadId = ThreadId.make("agenda-visuals");
    const time = yield* DateTime.now;
    const page = (owner: string) => ({
      htmlRender: { attachmentId: createAttachmentId(owner, "html"), title: "View", height: 300 },
    });
    const a = page(threadId),
      b = page(threadId);
    const tool = (
      ordinal: number,
      output: { itemId: string } | ReturnType<typeof page>,
      run = "run:one",
      running = false,
    ) => {
      const decision = "itemId" in output;
      return sink.write({
        events: [
          {
            id: EventId.make("event:" + ordinal + ":" + running),
            threadId,
            occurredAt: time,
            type: "turn-item.updated",
            payload: {
              id: TurnItemId.make("call:" + ordinal),
              threadId,
              runId: RunId.make(run),
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal,
              status: running ? "running" : "completed",
              title: null,
              startedAt: time,
              completedAt: running ? null : time,
              updatedAt: time,
              type: "dynamic_tool",
              toolName: decision ? "mcp__t3_code__tell_user" : "mcp__t3_code__html_render",
              input: decision ? { kind: "decide" } : {},
              output: [{ type: "text", text: JSON.stringify(output) }],
            },
          },
        ],
      });
    };
    yield* tool(1, a);
    yield* tool(2, { itemId: "info:first" });
    yield* tool(3, page("unrelated"));
    yield* tool(4, page(threadId), "run:other");
    yield* tool(5, b, "run:one", true);
    yield* tool(6, { itemId: "info:second" });
    yield* tool(5, b);
    const linked = yield* sql`SELECT decision,attachment_id FROM agenda_visuals ORDER BY decision`;
    assert.deepStrictEqual(
      linked.map((x) => [x.decision, x.attachment_id]),
      [
        ["info:first", a.htmlRender.attachmentId],
        ["info:second", b.htmlRender.attachmentId],
      ],
    );
  }).pipe(Effect.provide(layer)),
);

it.effect("Agenda commits spans and cursor together across failure, retry and restart", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "agenda-extraction-" });
    const db = Layer.merge(services, OpenItems.layer).pipe(
      Layer.provideMerge(Sqlite.layerFromPath(path.join(dir, "statev2.sqlite"))),
      Layer.provide(NodeCrypto.layer),
    );
    const threadId = ThreadId.make("restart");
    const time = yield* DateTime.now;
    const messageId = MessageId.make("request");
    const event = {
      id: EventId.make("request-event"),
      type: "message.updated",
      threadId,
      occurredAt: time,
      payload: {
        id: messageId,
        threadId,
        role: "user",
        creationSource: "mobile",
        createdBy: "user",
        text: "Fix app.ts now. Always preserve drafts. " + "x".repeat(9000),
        nodeId: null,
        runId: null,
        attachments: [],
        streaming: false,
        createdAt: time,
        updatedAt: time,
      },
    } as const;
    const { stored, itemId } = yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sink = yield* EventSink.EventSinkV2;
      const open = yield* OpenItems.OpenItems;
      yield* sql`CREATE TRIGGER reject_span BEFORE INSERT ON agenda_intake BEGIN SELECT RAISE(ABORT,'manifest failure'); END`;
      yield* sink.write({ events: [event] }).pipe(Effect.flip);
      assert.lengthOf(yield* sql`SELECT * FROM agenda_extraction_progress`, 0);
      assert.lengthOf(yield* sql`SELECT * FROM orchestration_events`, 0);
      yield* sql`DROP TRIGGER reject_span`;
      const [stored] = yield* sink.write({ events: [event] });
      const { itemId } = yield* open.create({
        kind: "request",
        text: "Fix app.ts",
        askerThreadId: threadId,
        sourceMessageId: messageId,
      });
      return { stored: stored!, itemId };
    }).pipe(Effect.provide(Layer.fresh(db)));
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sink = yield* EventSink.EventSinkV2;
      const open = yield* OpenItems.OpenItems;
      yield* captureAgendaSource(sql, stored);
      const [progress] = yield* sql`SELECT * FROM agenda_extraction_progress`;
      assert.strictEqual(progress?.last_sequence, stored.sequence);
      assert.strictEqual(progress?.processed, 1);
      assert.strictEqual(progress?.scanned_units, extractionLimit);
      const spans = yield* sql`SELECT * FROM agenda_candidates ORDER BY start_offset`;
      assert.deepStrictEqual(
        spans.map((s) => [
          s.kind,
          s.truncated,
          event.payload.text.slice(Number(s.start_offset), Number(s.end_offset)),
        ]),
        [
          ["request", 1, "Fix app.ts now."],
          ["instruction", 1, "Always preserve drafts."],
        ],
      );
      yield* sink.write({
        events: [
          {
            ...event,
            id: EventId.make("report"),
            payload: {
              ...event.payload,
              id: MessageId.make("report"),
              role: "assistant",
              createdBy: "agent",
              creationSource: "provider",
              text: "All done. I will not change this.",
            },
          },
        ],
      });
      assert.lengthOf(
        yield* sql`SELECT * FROM open_items WHERE item_id=${itemId} AND closed_at IS NULL`,
        1,
      );
      assert.lengthOf(yield* sql`SELECT * FROM agenda_link_suggestions`, 0);
      yield* open.close({ itemId, resolution: "done" });
      assert.lengthOf(
        yield* sql`SELECT * FROM open_items WHERE item_id=${itemId} AND closed_at IS NOT NULL`,
        1,
      );
      assert.lengthOf(yield* sql`SELECT * FROM agenda_candidates`, 2);
    }).pipe(Effect.provide(Layer.fresh(db)));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it("Agenda respects quoted material, source boundaries and per-message limits", () => {
  const text =
    "> Please delete this.\n~~~\nRun the test.\n~~~\n1. Check 🧪 src/app.ts.\nNever share it.";
  const result = extractAgenda("user", text);
  assert.deepStrictEqual(
    result.spans.map((s) => text.slice(s.start, s.end)),
    ["Check 🧪 src/app.ts.", "Never share it."],
  );
  assert.deepStrictEqual(extractAgenda("assistant", "They said “I will publish this.”").spans, []);
  assert.deepStrictEqual(
    extractAgenda("assistant", "The job is running. Waiting for the result.").spans,
    [],
  );
  const many = extractAgenda("user", "Please check. ".repeat(20));
  assert.lengthOf(many.spans, 16);
  assert.isTrue(many.truncated);
});

it("Agenda separates shorthand actions from reports and advice", () => {
  for (const [role, text, kind] of [
    ["assistant", "Now applying the fixes found during review.", "promise"],
    ["assistant", "Now rerun the checks.", "promise"],
    ["assistant", "Checking whether the job finished.", "promise"],
    ["assistant", "Running focused tests.", "promise"],
    ["assistant", "I’m using the layout tool.", "promise"],
    ["user", "Well then let's check it.", "request"],
    ["user", "What's missing", "request"],
    ["user", "I just want the export.", "request"],
    ["user", "Yeah well I don't want the sidebar.", "instruction"],
  ] as const) {
    assert.deepStrictEqual(
      extractAgenda(role, text).spans,
      [{ kind, start: 0, end: text.length }],
      text,
    );
  }
  for (const text of [
    "Searching for “blue” missed nested folders.",
    "Running the suite took five minutes.",
    "I’ll be notified when it finishes.",
    "Testing is complete.",
    "Check run in progress.",
    "Now waiting for CI.",
    "Run the command yourself.",
    "I’m not using that.",
    "Now check your inbox.",
    "Running jobs: 3.",
    "Searching found three matches.",
    "Rendering passed.",
  ])
    assert.deepStrictEqual(extractAgenda("assistant", text).spans, [], text);
  assert.deepStrictEqual(extractAgenda("user", "Still don’t see the export.").spans, []);
});
