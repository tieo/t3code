import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentThreadShell } from "./models.ts";

function runShell(
  id: string,
  run: { status: string; attentionKind?: string | null; lastErrorClass?: string | null },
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
      ? { attention: { runId: `run:${id}`, sourceRunId: `run:${id}`, kind: run.attentionKind } }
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

  it("collapses completions nobody classified, usage-limit and seat failures, and cancelled runs into Maybe", () => {
    const partition = partitionThreadList({
      threads: [
        runShell("never-classified", { status: "completed" }),
        runShell("unclassified", { status: "completed", attentionKind: "unclassified" }),
        runShell("limited", { status: "failed", lastErrorClass: "usage_limit" }),
        runShell("no-seat", { status: "failed", lastErrorClass: "seat_unavailable" }),
        runShell("stopped", { status: "cancelled" }),
      ],
      now: "2026-04-10T12:00:00.000Z",
    });
    expect(partition.maybeThreads.map((thread) => thread.id)).toEqual([
      "never-classified",
      "unclassified",
      "limited",
      "no-seat",
      "stopped",
    ]);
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
    expect(partition.maybeThreads).toEqual([]);
    expect(partition.activeThreads.map((thread) => thread.id).sort()).toEqual([
      "input",
      "interrupted",
      "limited-pending",
      "provider-failed",
      "result",
      "running",
    ]);
  });
});
