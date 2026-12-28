import { EventId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ModelSelection } from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { makeFailureReports } from "./FailureReporting.ts";

const provider = ProviderInstanceId.make("provider-test");
const projectId = ProjectId.make("project-test");
const modelSelection = ModelSelection.make({ instanceId: provider, model: "model-test" });
const now = DateTime.makeUnsafe("2026-12-28T00:00:00.000Z");

function threadCreated(input: {
  id: string;
  title: string;
  creationSource?: "server" | "web";
  runtimeMode?: "approval-required" | "full-access";
}): OrchestrationV2DomainEvent {
  const id = ThreadId.make(input.id);
  return {
    id: EventId.make(`event:${input.id}:created`),
    type: "thread.created",
    threadId: id,
    occurredAt: now,
    payload: {
      createdBy: "user",
      creationSource: input.creationSource ?? "web",
      id,
      projectId,
      title: input.title,
      providerInstanceId: provider,
      modelSelection,
      runtimeMode: input.runtimeMode ?? "approval-required",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
  } as OrchestrationV2DomainEvent;
}

describe("thread runtime mode reports", () => {
  it("reports a restricted thread the user or an agent created", () => {
    const reports = makeFailureReports()(
      [threadCreated({ id: "thread-restricted", title: "Real work" })],
      DateTime.toEpochMillis(now),
    );
    expect(reports.map((report) => report.kind)).toEqual(["thread-runtime-mode"]);
  });

  it("does not report the health probe's deliberately restricted threads", () => {
    const reports = makeFailureReports()(
      [
        threadCreated({
          id: "thread-probe",
          title: "T3 Code probe 2026-12-28T00:00:00.000Z",
          creationSource: "server",
        }),
      ],
      DateTime.toEpochMillis(now),
    );
    expect(reports).toEqual([]);
  });

  it("still reports a restricted server thread that is not a probe", () => {
    const reports = makeFailureReports()(
      [
        threadCreated({
          id: "thread-server-job",
          title: "Scheduled job",
          creationSource: "server",
        }),
      ],
      DateTime.toEpochMillis(now),
    );
    expect(reports.map((report) => report.kind)).toEqual(["thread-runtime-mode"]);
  });

  it("does not report full-access threads", () => {
    const reports = makeFailureReports()(
      [threadCreated({ id: "thread-full", title: "Real work", runtimeMode: "full-access" })],
      DateTime.toEpochMillis(now),
    );
    expect(reports).toEqual([]);
  });
});
