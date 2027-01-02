import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  deriveThreadRunId,
} from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentThreadShell } from "./models.ts";

function runShell(
  id: string,
  run: {
    status: string;
    attentionKind?: string | null;
    attentionRunId?: string;
    lastErrorClass?: string | null;
  },
): EnvironmentThreadShell {
  const thread = shell(id, null) as unknown as Record<string, unknown>;
  thread.latestRun = { runId: `run:${id}`, status: run.status };
  thread.runtime = {
    status: run.status,
    activeRunId: null,
    providerInstanceId: "provider",
    providerName: null,
    lastError: null,
    lastErrorClass: run.lastErrorClass ?? null,
    updatedAt: "2026-04-10T00:00:00.000Z",
  };
  thread.source = {
    pendingRuntimeRequest: null,
    ...(run.attentionKind
      ? {
          attention: {
            runId: run.attentionRunId ?? `run:${id}`,
            sourceRunId: run.attentionRunId ?? `run:${id}`,
            kind: run.attentionKind,
          },
        }
      : {}),
  };
  return thread as unknown as EnvironmentThreadShell;
}
import { partitionThreadList } from "./threadList.ts";

function shell(id: string, snoozedUntil: string | null): EnvironmentThreadShell {
  const thread: Partial<EnvironmentThreadShell> = {
    id: ThreadId.make(id),
    environmentId: EnvironmentId.make("env-a"),
    projectId: ProjectId.make("project-a"),
    title: id,
    updatedAt: "2026-04-10T00:00:00.000Z",
    archivedAt: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: ThreadId.make(id) },
    snoozedUntil,
  };
  return thread as EnvironmentThreadShell;
}

// state:agent.session=interrupted,running
describe("partitionThreadList", () => {
  it("orders snoozed threads by wake time, missing or invalid wakes first, ties in input order", () => {
    const partition = partitionThreadList({
      threads: [
        shell("late", "2026-04-12T09:00:00.000Z"),
        shell("tie-a", "2026-04-11T09:00:00.000Z"),
        shell("invalid", "not a date"),
        shell("early", "2026-04-10T13:00:00.000Z"),
        shell("tie-b", "2026-04-11T09:00:00.000Z"),
        shell("missing", null),
      ],
      now: "2026-04-10T12:00:00.000Z",
      overrideThread: (thread) => ({ section: "snoozed", thread }),
    });

    expect(partition.snoozedThreads.map((thread) => thread.id)).toEqual([
      "invalid",
      "missing",
      "early",
      "tie-a",
      "tie-b",
      "late",
    ]);
  });

  it("keeps completions nobody classified, maybe completions, usage-limit and seat failures, and cancelled runs in Active", () => {
    const partition = partitionThreadList({
      threads: [
        runShell("never-classified", { status: "completed" }),
        runShell("unclassified", { status: "completed", attentionKind: "unclassified" }),
        runShell("uncertain", { status: "completed", attentionKind: "maybe" }),
        runShell("limited", { status: "failed", lastErrorClass: "usage_limit" }),
        runShell("no-seat", { status: "failed", lastErrorClass: "seat_unavailable" }),
        runShell("stopped", { status: "cancelled" }),
      ],
      now: "2026-04-10T12:00:00.000Z",
    });
    expect(partition.activeThreads.map((thread) => thread.id).sort()).toEqual([
      "limited",
      "never-classified",
      "no-seat",
      "stopped",
      "uncertain",
      "unclassified",
    ]);
    expect(partition.routineThreads).toEqual([]);
    expect(partition.searchableThreads).toHaveLength(6);
  });

  it("leaves snoozed and settled classifications unchanged for former Maybe shapes", () => {
    const snoozed = runShell("snoozed-maybe", { status: "completed", attentionKind: "maybe" });
    const settled = runShell("settled-unclassified", {
      status: "completed",
      attentionKind: "unclassified",
    }) as unknown as Record<string, unknown>;
    const partition = partitionThreadList({
      threads: [
        { ...snoozed, snoozedUntil: "2026-04-11T09:00:00.000Z" },
        { ...settled, settledOverride: "settled" } as unknown as EnvironmentThreadShell,
      ],
      now: "2026-04-10T12:00:00.000Z",
    });
    expect(partition.snoozedThreads.map((thread) => thread.id)).toEqual(["snoozed-maybe"]);
    expect(partition.settledThreads.map((thread) => thread.id)).toEqual(["settled-unclassified"]);
    expect(partition.activeThreads).toEqual([]);
  });

  it("keeps results, inputs, genuine failures and pending requests in the main list", () => {
    const pending = runShell("limited-pending", {
      status: "failed",
      lastErrorClass: "usage_limit",
    }) as unknown as Record<string, unknown>;
    pending.source = {
      attention: undefined,
      pendingRuntimeRequest: { id: "req-1", kind: "user_input" },
    };
    const partition = partitionThreadList({
      threads: [
        runShell("result", { status: "completed", attentionKind: "result" }),
        runShell("input", { status: "completed", attentionKind: "input" }),
        runShell("provider-failed", { status: "failed", lastErrorClass: "provider_error" }),
        runShell("interrupted", { status: "interrupted" }),
        runShell("running", { status: "running", lastErrorClass: "usage_limit" }),
        pending as unknown as EnvironmentThreadShell,
      ],
      now: "2026-04-10T12:00:00.000Z",
    });
    expect(partition.activeThreads.map((thread) => thread.id).sort()).toEqual([
      "input",
      "interrupted",
      "limited-pending",
      "provider-failed",
      "result",
      "running",
    ]);
  });

  it("lists interrupted initial agent launches in Active, beside started work and user attention", () => {
    const interrupted = runShell("interrupted-launch", { status: "interrupted" });
    const first = {
      ...interrupted,
      latestRun: {
        ...interrupted.latestRun!,
        startedAt: null,
        runId: deriveThreadRunId(interrupted.id, 1),
      },
      latestUserAuthoredMessageAt: null,
      source: { ...interrupted.source, createdBy: "agent" as const },
    };
    const started = { ...first, latestRun: { ...first.latestRun, startedAt: first.updatedAt } };
    const continuation = {
      ...first,
      latestRun: { ...first.latestRun, runId: deriveThreadRunId(first.id, 2) },
    };
    const human = { ...first, latestUserAuthoredMessageAt: first.updatedAt };
    const question = { ...first, hasPendingUserInput: true };
    const pinned = { ...first, pinnedAt: first.updatedAt };
    const result = {
      ...first,
      source: {
        ...first.source,
        attention: {
          kind: "result" as const,
          runId: first.latestRun.runId,
          sourceRunId: first.latestRun.runId,
        },
      },
    };
    const now = first.updatedAt;

    expect(partitionThreadList({ threads: [first], now }).activeThreads).toEqual([first]);
    for (const control of [started, continuation, human, question, result]) {
      expect(partitionThreadList({ threads: [control], now }).activeThreads).toEqual([control]);
    }
    expect(partitionThreadList({ threads: [pinned], now }).pinnedThreads).toEqual([pinned]);
  });

  it("keeps routine completions searchable without listing them, while maybe completions stay in Active", () => {
    const routine = runShell("routine", { status: "completed", attentionKind: "routine" });
    const stale = runShell("stale-routine", {
      status: "completed",
      attentionKind: "routine",
      attentionRunId: "run:older",
    });
    const result = runShell("result", { status: "completed", attentionKind: "result" });
    const failure = runShell("failure", { status: "failed", lastErrorClass: "provider_error" });
    const uncertain = runShell("uncertain", { status: "completed", attentionKind: "maybe" });
    const partition = partitionThreadList({
      threads: [
        routine,
        { ...routine, id: ThreadId.make("pinned-routine"), pinnedAt: routine.updatedAt },
        stale,
        result,
        failure,
        uncertain,
      ],
      now: "2026-04-10T12:00:00.000Z",
    });

    expect(partition.activeThreads.map((thread) => thread.id).sort()).toEqual([
      "failure",
      "result",
      "stale-routine",
      "uncertain",
    ]);
    expect(partition.pinnedThreads.map((thread) => thread.id)).toEqual(["pinned-routine"]);
    expect(partition.searchableThreads).toContain(routine);
    expect(partition.settledThreads).toEqual([]);
  });

  it("keeps 0-item idle agent/system threads in Active alongside user drafts", () => {
    const idleAgent = shell("morning-wake-up", null) as unknown as Record<string, unknown>;
    idleAgent.latestRun = null;
    idleAgent.latestUserMessageAt = null;
    idleAgent.latestUserAuthoredMessageAt = null;
    idleAgent.source = { createdBy: "agent", pendingRuntimeRequest: null };

    const idleSystem = shell("system-empty", null) as unknown as Record<string, unknown>;
    idleSystem.latestRun = null;
    idleSystem.latestUserMessageAt = null;
    idleSystem.latestUserAuthoredMessageAt = null;
    idleSystem.source = { createdBy: "system", pendingRuntimeRequest: null };

    const userDraft = shell("user-draft", null) as unknown as Record<string, unknown>;
    userDraft.latestRun = null;
    userDraft.latestUserMessageAt = null;
    userDraft.latestUserAuthoredMessageAt = null;
    userDraft.source = { createdBy: "user", pendingRuntimeRequest: null };

    const partition = partitionThreadList({
      threads: [
        idleAgent as unknown as EnvironmentThreadShell,
        idleSystem as unknown as EnvironmentThreadShell,
        userDraft as unknown as EnvironmentThreadShell,
      ],
      now: "2026-12-29T13:45:00.000Z",
    });

    expect(partition.activeThreads.map((thread) => thread.id).sort()).toEqual([
      "morning-wake-up",
      "system-empty",
      "user-draft",
    ]);
  });
});
