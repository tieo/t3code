import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProviderSessionId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ProviderCapabilities,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";

import { ClaudeProviderCapabilities } from "./Adapters/ClaudeAdapter.ts";
import { CursorProviderCapabilities } from "@t3tools/provider-cursor/testing";
import * as CommandPolicy from "./CommandPolicy.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";

const commandId = CommandId.make("command-policy-test");
const threadId = ThreadId.make("command-policy-thread");
const activeRunId = RunId.make("command-policy-active-run");
const activeAttemptId = RunAttemptId.make("command-policy-active-attempt");
const userMessageId = MessageId.make("command-policy-user-message");

const baseCapabilities: OrchestrationV2ProviderCapabilities = CodexProviderCapabilities;

function capabilities(
  override: (current: OrchestrationV2ProviderCapabilities) => OrchestrationV2ProviderCapabilities,
): OrchestrationV2ProviderCapabilities {
  return override(baseCapabilities);
}

function dispatchProjection(
  sessionCapabilities?: OrchestrationV2ProviderCapabilities,
): OrchestrationV2ThreadProjection {
  const providerThreadId = ProviderThreadId.make("command-policy-provider-thread");
  const providerSessionId = ProviderSessionId.make("command-policy-provider-session");
  return {
    runs:
      sessionCapabilities === undefined
        ? []
        : [
            {
              id: activeRunId,
              status: "running",
              providerThreadId,
              activeAttemptId,
              userMessageId,
            },
          ],
    runtimeRequests: [],
    messages: [{ id: userMessageId, text: "first", attachments: [] }],
    providerThreads:
      sessionCapabilities === undefined ? [] : [{ id: providerThreadId, providerSessionId }],
    providerSessions:
      sessionCapabilities === undefined
        ? []
        : [{ id: providerSessionId, capabilities: sessionCapabilities }],
    providerTurns:
      sessionCapabilities === undefined
        ? []
        : [{ runAttemptId: activeAttemptId, status: "running" }],
  } as unknown as OrchestrationV2ThreadProjection;
}

it("resolves automatic message delivery from authoritative provider capabilities", () => {
  assert.deepEqual(
    CommandPolicy.resolveMessageDispatchIntent(
      dispatchProjection(),
      { type: "start_immediately" },
      "auto",
    ),
    { type: "start_immediately" },
  );
  assert.deepEqual(
    CommandPolicy.resolveMessageDispatchIntent(
      dispatchProjection(baseCapabilities),
      { type: "start_immediately" },
      "auto",
    ),
    { type: "steer_active", targetRunId: activeRunId },
  );
  assert.deepEqual(
    CommandPolicy.resolveMessageDispatchIntent(
      dispatchProjection(
        capabilities((current) => ({
          ...current,
          turns: {
            ...current.turns,
            supportsActiveSteering: false,
            supportsQueuedMessages: true,
            supportsSteeringByInterruptRestart: true,
          },
        })),
      ),
      { type: "start_immediately" },
      "auto",
    ),
    { type: "queue_after_active" },
  );
  assert.deepEqual(
    CommandPolicy.resolveMessageDispatchIntent(
      dispatchProjection(
        capabilities((current) => ({
          ...current,
          turns: {
            ...current.turns,
            supportsActiveSteering: false,
            supportsQueuedMessages: false,
            supportsSteeringByInterruptRestart: true,
          },
        })),
      ),
      { type: "start_immediately" },
      "auto",
    ),
    { type: "restart_active", targetRunId: activeRunId },
  );
});

it.each(["preparing"] as const)(
  "queues an automatic message while the handoff run is %s",
  (status) => {
    const projection = dispatchProjection(baseCapabilities);
    assert.deepEqual(
      CommandPolicy.resolveMessageDispatchIntent(
        { ...projection, runs: projection.runs.map((run) => ({ ...run, status })) },
        { type: "start_immediately" },
        "auto",
      ),
      { type: "queue_after_active" },
    );
  },
);

it("lets a human message supersede a pre-start automatic wake, and nothing else", () => {
  const projection = (
    message: Record<string, unknown>,
    turns: ReadonlyArray<Record<string, unknown>> = [],
  ) =>
    ({
      ...dispatchProjection(baseCapabilities),
      runs: [{ id: activeRunId, status: "starting", activeAttemptId, userMessageId }],
      messages: [{ id: userMessageId, text: "wake up", attachments: [], ...message }],
      providerTurns: turns,
    }) as unknown as OrchestrationV2ThreadProjection;
  const human = { createdBy: "user" as const, scheduledTaskId: undefined };
  const automatic = { createdBy: "system" as const };

  // The deferred-wake shape: starting, no provider turn yet, automatic message.
  assert.equal(
    CommandPolicy.humanTakeoverOfPrestartAutomaticRun(projection(automatic), human),
    activeRunId,
  );
  const steer = {
    ...human,
    creationSource: "mobile",
    dispatchMode: { type: "start_immediately" },
    deliveryIntent: "steer",
    text: "Check progress",
    attachments: [],
  } as const;
  assert.deepEqual(CommandPolicy.resolveMessageDispatch(projection(automatic), steer), {
    type: "queue_after_active",
  });
  assert.deepEqual(CommandPolicy.resolveMessageDispatch(projection(human), steer), {
    type: "steer_active",
    targetRunId: activeRunId,
  });
  // Once the turn exists, the wake is launching for real and is left alone.
  assert.equal(
    CommandPolicy.humanTakeoverOfPrestartAutomaticRun(
      projection(automatic, [{ runAttemptId: activeAttemptId, status: "pending" }]),
      human,
    ),
    undefined,
  );
  // Agents and scheduled sends never supersede.
  assert.equal(
    CommandPolicy.humanTakeoverOfPrestartAutomaticRun(projection(automatic), {
      createdBy: "agent",
      scheduledTaskId: undefined,
    }),
    undefined,
  );
  assert.equal(
    CommandPolicy.humanTakeoverOfPrestartAutomaticRun(projection(automatic), {
      createdBy: "user",
      scheduledTaskId: ScheduledTaskId.make("sched:1"),
    }),
    undefined,
  );
  // A human-started run is not superseded by the next human message.
  assert.equal(
    CommandPolicy.humanTakeoverOfPrestartAutomaticRun(projection(human), human),
    undefined,
  );
  // A maintenance command already starting is never stopped for a takeover.
  assert.equal(
    CommandPolicy.humanTakeoverOfPrestartAutomaticRun(
      projection({ createdBy: "system", text: "/compact" }),
      human,
    ),
    undefined,
  );
});

it.each([
  ["has completed", [{ runAttemptId: activeAttemptId, status: "completed" }]],
  [
    "belongs to a previous attempt",
    [{ runAttemptId: RunAttemptId.make("previous-attempt"), status: "running" }],
  ],
])("queues only automatic delivery when the active run's provider turn %s", (_, providerTurns) => {
  const projection = {
    ...dispatchProjection(baseCapabilities),
    providerTurns,
  } as unknown as OrchestrationV2ThreadProjection;
  assert.deepEqual(
    CommandPolicy.resolveMessageDispatchIntent(projection, { type: "start_immediately" }, "auto"),
    { type: "queue_after_active" },
  );
  assert.deepEqual(
    CommandPolicy.resolveMessageDispatchIntent(projection, { type: "start_immediately" }, "steer"),
    { type: "steer_active", targetRunId: activeRunId },
  );
  assert.deepEqual(
    CommandPolicy.resolveMessageDispatchIntent(
      projection,
      { type: "start_immediately" },
      "restart",
    ),
    { type: "restart_active", targetRunId: activeRunId },
  );
});

it.each(["auto", "steer"] as const)(
  "queues %s input when a question starts waiting before the send arrives",
  (intent) => {
    const projection = dispatchProjection(baseCapabilities);
    assert.deepEqual(
      CommandPolicy.resolveMessageDispatchIntent(
        { ...projection, runs: projection.runs.map((run) => ({ ...run, status: "waiting" })) },
        { type: "start_immediately" },
        intent,
      ),
      { type: "queue_after_active" },
    );
  },
);

it.each(["mobile", "web"] as const)(
  "keeps %s messages separate from a live question but steers after its answer",
  (creationSource) => {
    const projection = dispatchProjection(baseCapabilities);
    for (const status of ["pending", "resolved"] as const) {
      const current = {
        ...projection,
        providerTurns: [{ id: "turn", runAttemptId: activeAttemptId, status: "running" }],
        runtimeRequests: [
          {
            id: "question",
            kind: "user_input",
            status,
            providerTurnId: "turn",
            responseCapability: { type: "live" },
          },
        ],
      } as unknown as OrchestrationV2ThreadProjection;
      assert.deepEqual(
        CommandPolicy.resolveMessageDispatch(current, {
          creationSource,
          createdBy: "user",
          dispatchMode: { type: "start_immediately" },
          deliveryIntent: "steer",
          text: "Other work",
          attachments: [],
        }),
        status === "pending"
          ? { type: "queue_after_active" }
          : { type: "steer_active", targetRunId: activeRunId },
      );
    }
  },
);

// regression: #26695 an interrupt-restart steer cancels Copilot's background agents
it("queues a steer for a provider that cannot steer either way", () => {
  const projection = dispatchProjection(
    capabilities((current) => ({
      ...current,
      turns: {
        ...current.turns,
        supportsActiveSteering: false,
        supportsSteeringByInterruptRestart: false,
        supportsQueuedMessages: true,
      },
    })),
  );
  for (const deliveryIntent of ["auto", "steer"] as const) {
    assert.deepEqual(
      CommandPolicy.resolveMessageDispatchIntent(
        projection,
        { type: "start_immediately" },
        deliveryIntent,
      ),
      { type: "queue_after_active" },
    );
  }
  assert.deepEqual(
    CommandPolicy.resolveMessageDispatchIntent(projection, {
      type: "steer_active",
      targetRunId: activeRunId,
    }),
    { type: "queue_after_active" },
  );
  assert.deepEqual(
    CommandPolicy.resolveMessageDispatchIntent(
      projection,
      { type: "start_immediately" },
      "restart",
    ),
    { type: "restart_active", targetRunId: activeRunId },
  );
  assert.deepEqual(
    CommandPolicy.resolveMessageDispatchIntent(projection, {
      type: "steer_active",
      targetRunId: RunId.make("command-policy-missing-run"),
    }),
    { type: "steer_active", targetRunId: RunId.make("command-policy-missing-run") },
  );
});

// regression: #32606 a slash command steered into a running turn replaced the task
it.each([
  ["/compact", { type: "queue_after_active" }],
  ["/home/me/x.ts fails", { type: "steer_active", targetRunId: activeRunId }],
] as const)("steers %j only when it is not a slash command", (text, expected) => {
  const projection = dispatchProjection(baseCapabilities);
  for (const deliveryIntent of ["auto", "steer"] as const) {
    assert.deepEqual(
      CommandPolicy.resolveMessageDispatch(projection, {
        dispatchMode: { type: "start_immediately" },
        deliveryIntent,
        creationSource: "mobile",
        createdBy: "user",
        text,
        attachments: [],
      }),
      expected,
    );
  }
});

it.each(["/compact"])("queues a steer sent while %s runs", (text) => {
  const projection = dispatchProjection(baseCapabilities);
  const maintenance = {
    ...projection,
    messages: [{ id: userMessageId, text, attachments: [] }],
  } as unknown as OrchestrationV2ThreadProjection;
  for (const deliveryIntent of ["auto", "steer"] as const) {
    assert.deepEqual(
      CommandPolicy.resolveMessageDispatchIntent(
        maintenance,
        { type: "start_immediately" },
        deliveryIntent,
      ),
      { type: "queue_after_active" },
    );
  }
  assert.deepEqual(
    CommandPolicy.resolveMessageDispatchIntent(maintenance, {
      type: "steer_active",
      targetRunId: activeRunId,
    }),
    { type: "queue_after_active" },
  );
  assert.deepEqual(
    CommandPolicy.resolveMessageDispatchIntent(
      maintenance,
      { type: "start_immediately" },
      "restart",
    ),
    { type: "restart_active", targetRunId: activeRunId },
  );
});

const layer = it.layer(CommandPolicy.layer);

layer("CommandPolicyV2", (it) => {
  it.effect("falls back to portable context when Cursor cannot fork natively", () =>
    Effect.gen(function* () {
      const policy = yield* CommandPolicy.CommandPolicyV2;

      const result = yield* policy.decideForkExecution({
        commandId,
        threadId,
        providerInstanceId: ProviderInstanceId.make("cursor"),
        capabilities: CursorProviderCapabilities,
        sameProvider: true,
        hasStrongNativeSource: true,
        hasNativeTurnBoundary: false,
        sourceRunStatus: "completed",
        fromSpecificTurn: true,
        sourceBusy: false,
      });

      assert.equal(result, "portable_context");
    }),
  );

  it.effect.each([
    {
      provider: "codex",
      capabilities: CodexProviderCapabilities,
      hasNativeTurnBoundary: true,
      busyStrategy: "native_fork",
    },
    {
      provider: "codex without busy forks",
      capabilities: {
        ...CodexProviderCapabilities,
        threads: { ...CodexProviderCapabilities.threads, canForkWhileSourceRunning: undefined },
      },
      hasNativeTurnBoundary: true,
      busyStrategy: "portable_context",
    },
    {
      provider: "codex",
      capabilities: CodexProviderCapabilities,
      hasNativeTurnBoundary: false,
      busyStrategy: "portable_context",
    },
    {
      provider: "claudeAgent",
      capabilities: ClaudeProviderCapabilities,
      hasNativeTurnBoundary: false,
      busyStrategy: "native_fork",
    },
  ] satisfies ReadonlyArray<{
    provider: string;
    capabilities: OrchestrationV2ProviderCapabilities;
    hasNativeTurnBoundary: boolean;
    busyStrategy: CommandPolicy.ForkExecutionPolicyV2;
  }>)(
    "forks a busy $provider source with hasNativeTurnBoundary=$hasNativeTurnBoundary as $busyStrategy",
    ({ capabilities, hasNativeTurnBoundary, busyStrategy }) =>
      Effect.gen(function* () {
        const policy = yield* CommandPolicy.CommandPolicyV2;
        const decide = (sourceBusy: boolean) =>
          policy.decideForkExecution({
            commandId,
            threadId,
            providerInstanceId: ProviderInstanceId.make("custom-instance"),
            capabilities,
            sameProvider: true,
            hasStrongNativeSource: true,
            hasNativeTurnBoundary,
            sourceRunStatus: "completed",
            fromSpecificTurn: true,
            sourceBusy,
          });

        assert.equal(yield* decide(false), "native_fork");
        assert.equal(yield* decide(true), busyStrategy);
      }),
  );
});

it("queues a fresh message behind unheld queued runs instead of starting past them", () => {
  const queuedProjection = (queueHeld: boolean) =>
    ({
      runs: [
        {
          id: RunId.make("command-policy-queued-run"),
          status: "queued",
          queueHeld,
          providerThreadId: ProviderThreadId.make("command-policy-provider-thread"),
          userMessageId,
        },
      ],
      runtimeRequests: [],
      messages: [{ id: userMessageId, text: "first", attachments: [] }],
      providerThreads: [],
      providerSessions: [],
      providerTurns: [],
    }) as unknown as OrchestrationV2ThreadProjection;
  assert.deepEqual(
    CommandPolicy.resolveMessageDispatchIntent(
      queuedProjection(false),
      { type: "start_immediately" },
      "auto",
    ),
    { type: "queue_after_active" },
  );
  assert.deepEqual(
    CommandPolicy.resolveMessageDispatchIntent(
      queuedProjection(false),
      { type: "start_immediately" },
      "steer",
    ),
    { type: "queue_after_active" },
  );
  // Held runs cannot be promoted either; they must not strand a fresh send behind them.
  assert.deepEqual(
    CommandPolicy.resolveMessageDispatchIntent(
      queuedProjection(true),
      { type: "start_immediately" },
      "auto",
    ),
    { type: "start_immediately" },
  );
});
