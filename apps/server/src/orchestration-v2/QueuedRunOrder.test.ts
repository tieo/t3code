import * as DateTime from "effect/DateTime";
import fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import {
  JOB_RESULT_COALESCE_MS,
  type JobResultQueueEntry,
  jobResultCollectsUntil,
  jobResultStart,
  queuedRunsInDeliveryOrder,
} from "./QueuedRunOrder.ts";

const at = (time: string) => DateTime.makeUnsafe(`2026-01-01T${time}Z`);
const delegatedCompletion = {
  generation: 1,
  parentRunId: "run:parent",
  taskIds: ["task:child"],
};
const notification = {
  source: { kind: "background_task" },
  outcome: "updated",
  summary: "Background activity updated",
};

describe("queued run delivery order", () => {
  it.each([
    ["completions", { delegatedCompletion }],
    ["wake notifications", { notification }],
  ])("delivers %s and queued messages in request order, keeping manual queue order", (_, kind) => {
    const projection = {
      messages: [
        { id: "message:old" },
        { id: "message:moved" },
        { id: "message:earlier-automatic", ...kind },
        { id: "message:later-automatic", ...kind },
      ],
      runs: [
        {
          id: "run:old",
          ordinal: 3,
          queuePosition: 2,
          requestedAt: at("10:00:00"),
          status: "queued",
          userMessageId: "message:old",
        },
        {
          id: "run:moved",
          ordinal: 4,
          queuePosition: 1,
          requestedAt: at("10:02:00"),
          status: "queued",
          userMessageId: "message:moved",
        },
        {
          id: "run:earlier-automatic",
          ordinal: 2,
          queuePosition: 3,
          requestedAt: at("09:59:00"),
          status: "queued",
          userMessageId: "message:earlier-automatic",
        },
        {
          id: "run:later-automatic",
          ordinal: 5,
          queuePosition: 4,
          requestedAt: at("10:03:00"),
          status: "queued",
          userMessageId: "message:later-automatic",
        },
      ],
    } as never;

    expect(queuedRunsInDeliveryOrder(projection).map((run) => run.id)).toEqual([
      "run:earlier-automatic",
      "run:moved",
      "run:old",
      "run:later-automatic",
    ]);
  });

  it("keeps manual queue order for queued messages when history holds automatic ones", () => {
    const projection = {
      messages: [
        { id: "message:delivered-wake", notification },
        { id: "message:first" },
        { id: "message:moved" },
      ],
      runs: [
        {
          id: "run:delivered-wake",
          ordinal: 1,
          requestedAt: at("09:00:00"),
          status: "completed",
          userMessageId: "message:delivered-wake",
        },
        {
          id: "run:first",
          ordinal: 2,
          queuePosition: 2,
          requestedAt: at("10:00:00"),
          status: "queued",
          userMessageId: "message:first",
        },
        {
          id: "run:moved",
          ordinal: 3,
          queuePosition: 1,
          requestedAt: at("10:01:00"),
          status: "queued",
          userMessageId: "message:moved",
        },
      ],
    } as never;

    expect(queuedRunsInDeliveryOrder(projection).map((run) => run.id)).toEqual([
      "run:moved",
      "run:first",
    ]);
  });

  it("keeps request order for a wake saved behind a later completion", () => {
    // Positions an older server saved after moving the message to the end of the queue: it put
    // completions first and counted the wake as a message.
    const projection = {
      messages: [
        { id: "message:wake", notification },
        { id: "message:user" },
        { id: "message:completion", delegatedCompletion },
      ],
      runs: [
        {
          id: "run:wake",
          ordinal: 1,
          queuePosition: 2,
          requestedAt: at("10:00:00"),
          status: "queued",
          userMessageId: "message:wake",
        },
        {
          id: "run:user",
          ordinal: 2,
          queuePosition: 3,
          requestedAt: at("10:01:00"),
          status: "queued",
          userMessageId: "message:user",
        },
        {
          id: "run:completion",
          ordinal: 3,
          queuePosition: 1,
          requestedAt: at("10:02:00"),
          status: "queued",
          userMessageId: "message:completion",
        },
      ],
    } as never;

    expect(queuedRunsInDeliveryOrder(projection).map((run) => run.id)).toEqual([
      "run:wake",
      "run:user",
      "run:completion",
    ]);
  });

  // Incident my3p9o03-1b59ed15: a direct human message waits behind every agent run queued
  // before it (run 4559 started minutes after six agent runs). It must go first instead.
  const agentNotification = {
    notification: {
      kind: "command",
      commandId: "command:notification",
      providerInstanceId: "provider-instance",
      queuedAtEpochMs: 1,
    },
  };
  const agentQueue = () => ({
    messages: [
      { id: "message:agent-1", createdBy: "agent", ...delegatedCompletion },
      { id: "message:agent-2", createdBy: "agent", ...agentNotification },
      { id: "message:agent-3", createdBy: "agent" },
      { id: "message:agent-4", createdBy: "agent", ...delegatedCompletion },
      { id: "message:agent-5", createdBy: "agent", ...agentNotification },
      { id: "message:agent-6", createdBy: "agent" },
    ],
    runs: [
      {
        id: "run:agent-1",
        ordinal: 1,
        queuePosition: 1,
        requestedAt: at("10:00:00"),
        status: "queued",
        userMessageId: "message:agent-1",
      },
      {
        id: "run:agent-2",
        ordinal: 2,
        queuePosition: 2,
        requestedAt: at("10:01:00"),
        status: "queued",
        userMessageId: "message:agent-2",
      },
      {
        id: "run:agent-3",
        ordinal: 3,
        queuePosition: 3,
        requestedAt: at("10:02:00"),
        status: "queued",
        userMessageId: "message:agent-3",
      },
      {
        id: "run:agent-4",
        ordinal: 4,
        queuePosition: 4,
        requestedAt: at("10:03:00"),
        status: "queued",
        userMessageId: "message:agent-4",
      },
      {
        id: "run:agent-5",
        ordinal: 5,
        queuePosition: 5,
        requestedAt: at("10:04:00"),
        status: "queued",
        userMessageId: "message:agent-5",
      },
      {
        id: "run:agent-6",
        ordinal: 6,
        queuePosition: 6,
        requestedAt: at("10:05:00"),
        status: "queued",
        userMessageId: "message:agent-6",
      },
    ],
  });
  const agentIds = [
    "run:agent-1",
    "run:agent-2",
    "run:agent-3",
    "run:agent-4",
    "run:agent-5",
    "run:agent-6",
  ];

  // state:svc.capacity=cpu-loaded,room
  it("delivers a direct human message ahead of six queued agent runs", () => {
    const agents = agentQueue();
    const projection = {
      messages: [...agents.messages, { id: "message:human", createdBy: "user" }],
      runs: [
        ...agents.runs,
        {
          id: "run:human",
          ordinal: 7,
          queuePosition: 7,
          requestedAt: at("10:06:00"),
          status: "queued",
          userMessageId: "message:human",
        },
      ],
    } as never;

    expect(queuedRunsInDeliveryOrder(projection).map((run) => run.id)).toEqual([
      "run:human",
      ...agentIds,
    ]);
  });

  it("keeps the delivery order of an agent-only queue unchanged", () => {
    const projection = agentQueue() as never;

    expect(queuedRunsInDeliveryOrder(projection).map((run) => run.id)).toEqual(agentIds);
  });

  it("keeps multiple direct human messages in their own order ahead of agent runs", () => {
    const projection = {
      messages: [
        { id: "message:agent-1", createdBy: "agent", ...delegatedCompletion },
        { id: "message:human-1", createdBy: "user" },
        { id: "message:agent-2", createdBy: "agent", ...agentNotification },
        { id: "message:human-2", createdBy: "user" },
        { id: "message:agent-3", createdBy: "agent" },
      ],
      runs: [
        {
          id: "run:agent-1",
          ordinal: 1,
          queuePosition: 1,
          requestedAt: at("10:00:00"),
          status: "queued",
          userMessageId: "message:agent-1",
        },
        {
          id: "run:human-1",
          ordinal: 2,
          queuePosition: 2,
          requestedAt: at("10:01:00"),
          status: "queued",
          userMessageId: "message:human-1",
        },
        {
          id: "run:agent-2",
          ordinal: 3,
          queuePosition: 3,
          requestedAt: at("10:02:00"),
          status: "queued",
          userMessageId: "message:agent-2",
        },
        {
          id: "run:human-2",
          ordinal: 4,
          queuePosition: 4,
          requestedAt: at("10:03:00"),
          status: "queued",
          userMessageId: "message:human-2",
        },
        {
          id: "run:agent-3",
          ordinal: 5,
          queuePosition: 5,
          requestedAt: at("10:04:00"),
          status: "queued",
          userMessageId: "message:agent-3",
        },
      ],
    } as never;

    expect(queuedRunsInDeliveryOrder(projection).map((run) => run.id)).toEqual([
      "run:human-1",
      "run:human-2",
      "run:agent-1",
      "run:agent-2",
      "run:agent-3",
    ]);
  });

  it("keeps a manual reorder ahead of a direct human message", () => {
    // The user moved agent-2 to the front and placed the human message behind it: queue
    // positions no longer follow ordinal order, which is how moveQueuedRun records a move.
    const projection = {
      messages: [
        { id: "message:agent-1", createdBy: "agent" },
        { id: "message:agent-2", createdBy: "agent" },
        { id: "message:human", createdBy: "user" },
      ],
      runs: [
        {
          id: "run:agent-1",
          ordinal: 1,
          queuePosition: 3,
          requestedAt: at("10:00:00"),
          status: "queued",
          userMessageId: "message:agent-1",
        },
        {
          id: "run:agent-2",
          ordinal: 2,
          queuePosition: 1,
          requestedAt: at("10:01:00"),
          status: "queued",
          userMessageId: "message:agent-2",
        },
        {
          id: "run:human",
          ordinal: 3,
          queuePosition: 2,
          requestedAt: at("10:02:00"),
          status: "queued",
          userMessageId: "message:human",
        },
      ],
    } as never;

    expect(queuedRunsInDeliveryOrder(projection).map((run) => run.id)).toEqual([
      "run:agent-2",
      "run:human",
      "run:agent-1",
    ]);
  });

  it("keeps a running provider wake ahead of a direct human message", () => {
    const projection = {
      messages: [
        {
          id: "message:wake",
          createdBy: "agent",
          creationSource: "provider",
          ...agentNotification,
        },
        { id: "message:agent-1", createdBy: "agent", ...delegatedCompletion },
        { id: "message:human", createdBy: "user" },
        { id: "message:agent-2", createdBy: "agent" },
      ],
      runs: [
        {
          id: "run:wake",
          ordinal: 1,
          queuePosition: 1,
          requestedAt: at("10:00:00"),
          status: "queued",
          userMessageId: "message:wake",
        },
        {
          id: "run:agent-1",
          ordinal: 2,
          queuePosition: 2,
          requestedAt: at("10:01:00"),
          status: "queued",
          userMessageId: "message:agent-1",
        },
        {
          id: "run:human",
          ordinal: 3,
          queuePosition: 3,
          requestedAt: at("10:02:00"),
          status: "queued",
          userMessageId: "message:human",
        },
        {
          id: "run:agent-2",
          ordinal: 4,
          queuePosition: 4,
          requestedAt: at("10:03:00"),
          status: "queued",
          userMessageId: "message:agent-2",
        },
      ],
    } as never;

    expect(queuedRunsInDeliveryOrder(projection).map((run) => run.id)).toEqual([
      "run:wake",
      "run:human",
      "run:agent-1",
      "run:agent-2",
    ]);
  });

  it("keeps a requeued wake ahead of the later wakes it was placed before", () => {
    const projection = {
      messages: [
        { id: "message:requeued", notification },
        { id: "message:waiting", notification },
      ],
      runs: [
        {
          id: "run:waiting",
          ordinal: 1,
          queuePosition: 2,
          requestedAt: at("10:00:00"),
          status: "queued",
          userMessageId: "message:waiting",
        },
        {
          id: "run:requeued",
          ordinal: 2,
          queuePosition: 1,
          requestedAt: at("10:05:00"),
          status: "queued",
          userMessageId: "message:requeued",
        },
      ],
    } as never;

    expect(queuedRunsInDeliveryOrder(projection).map((run) => run.id)).toEqual([
      "run:requeued",
      "run:waiting",
    ]);
  });
});

// Random sequences of job results, a person's messages, turns ending and time passing, run
// through jobResultStart as the queue starts them. Replay a failure with JOB_RESULTS_SEED and
// JOB_RESULTS_PATH.
describe("job results that reach a thread", () => {
  type Entry = JobResultQueueEntry & { readonly label: string; readonly queuedAtMs: number };
  type Event =
    | { readonly type: "job_result" }
    | { readonly type: "user_message" }
    | { readonly type: "turn_ends" }
    | { readonly type: "time"; readonly ms: number };
  interface Model {
    nowMs: number;
    busy: boolean;
    queue: Array<Entry>;
    /** The turns started, each with the entries it carried. */
    readonly turns: Array<{ readonly atMs: number; readonly labels: ReadonlyArray<string> }>;
    readonly waits: Array<number>;
    sent: number;
  }

  // The queue starts after every change while the thread is idle, and again at a wait's end.
  const startQueue = (model: Model) => {
    if (model.busy) return;
    const decision = jobResultStart(model.queue, model.nowMs);
    if (decision.type === "wait") {
      model.waits.push(decision.untilMs);
      return;
    }
    if (model.queue.length === 0) return;
    const runId = decision.type === "start" ? decision.runId : model.queue[0]!.runId;
    const carries = decision.type === "start" ? decision.carries : [];
    // Adjacent job results at the head share one turn (queuedJobBatch).
    const batch =
      decision.type === "queue" && model.queue[0]!.kind === "job_result"
        ? model.queue.slice(
            0,
            model.queue.findIndex((entry) => entry.kind !== "job_result") === -1
              ? model.queue.length
              : model.queue.findIndex((entry) => entry.kind !== "job_result"),
          )
        : [];
    const taken = new Set([runId, ...carries, ...batch.map((entry) => entry.runId)]);
    model.turns.push({
      atMs: model.nowMs,
      labels: model.queue.filter((entry) => taken.has(entry.runId)).map((entry) => entry.label),
    });
    model.queue = model.queue.filter((entry) => !taken.has(entry.runId));
    model.busy = true;
  };

  const apply = (model: Model, event: Event) => {
    switch (event.type) {
      case "job_result":
      case "user_message": {
        model.sent += 1;
        const kind = event.type;
        model.queue.push({
          runId: `run:${model.sent}` as JobResultQueueEntry["runId"],
          kind,
          ...(kind === "job_result" && !model.busy
            ? { collectsUntilMs: jobResultCollectsUntil(model.queue, model.nowMs) }
            : {}),
          queuedAtMs: model.nowMs,
          label: `${kind}:${model.sent}`,
        });
        startQueue(model);
        return;
      }
      case "turn_ends":
        if (!model.busy) return;
        model.busy = false;
        startQueue(model);
        return;
      case "time": {
        const until = model.nowMs + event.ms;
        for (const wait of model.waits.toSorted((a, b) => a - b)) {
          if (wait > until) break;
          model.nowMs = Math.max(model.nowMs, wait);
          model.waits.splice(model.waits.indexOf(wait), 1);
          startQueue(model);
        }
        model.nowMs = until;
        return;
      }
    }
  };

  it("never delays a person's message, and gives each job result exactly one turn", () => {
    const seed = process.env.JOB_RESULTS_SEED;
    const path = process.env.JOB_RESULTS_PATH;
    fc.assert(
      fc.property(
        fc.array(
          fc.oneof(
            fc.constant<Event>({ type: "job_result" }),
            fc.constant<Event>({ type: "user_message" }),
            fc.constant<Event>({ type: "turn_ends" }),
            fc.integer({ min: 1, max: 30_000 }).map((ms): Event => ({ type: "time", ms })),
          ),
          { maxLength: 40 },
        ),
        (events) => {
          const model: Model = {
            nowMs: 0,
            busy: false,
            queue: [],
            turns: [],
            waits: [],
            sent: 0,
          };
          for (const event of events) {
            const wasIdle = !model.busy;
            const turnsBefore = model.turns.length;
            apply(model, event);
            // A message sent to an idle thread starts its turn at once, with the results before it.
            if (event.type === "user_message" && wasIdle) {
              expect(model.turns.length).toBe(turnsBefore + 1);
              expect(model.turns.at(-1)!.labels.at(-1)).toBe(`user_message:${model.sent}`);
              expect(model.queue).toHaveLength(0);
            }
            // An idle thread holds job results no longer than the window from the first.
            if (!model.busy && model.queue.length > 0) {
              const first = model.queue[0]!;
              expect(first.kind).toBe("job_result");
              expect(model.nowMs - first.queuedAtMs).toBeLessThan(JOB_RESULT_COALESCE_MS);
            }
          }
          // Whatever is still queued starts as turns end and windows pass.
          for (let round = 0; round <= model.sent; round++) {
            apply(model, { type: "turn_ends" });
            apply(model, { type: "time", ms: JOB_RESULT_COALESCE_MS });
          }
          expect(model.queue).toHaveLength(0);
          const delivered = model.turns.flatMap((turn) => turn.labels);
          expect(delivered).toHaveLength(model.sent);
          expect(new Set(delivered).size).toBe(model.sent);
        },
      ),
      {
        ...(seed === undefined ? {} : { seed: Number(seed) }),
        ...(path === undefined ? {} : { path }),
        numRuns: 500,
      },
    );
  });

  it("starts three results ended within five seconds of each other as one turn", () => {
    const model: Model = {
      nowMs: 0,
      busy: false,
      queue: [],
      turns: [],
      waits: [],
      sent: 0,
    };
    apply(model, { type: "job_result" });
    apply(model, { type: "time", ms: 2_000 });
    apply(model, { type: "job_result" });
    apply(model, { type: "time", ms: 3_000 });
    apply(model, { type: "job_result" });
    apply(model, { type: "time", ms: JOB_RESULT_COALESCE_MS });
    expect(model.turns.map((turn) => turn.labels)).toEqual([
      ["job_result:1", "job_result:2", "job_result:3"],
    ]);
  });
});
