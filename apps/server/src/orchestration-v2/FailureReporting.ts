import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import type { ErrorReport } from "@t3tools/shared/errorReporting";
import * as DateTime from "effect/DateTime";
import { asStartRetryItem } from "./StartRetry.ts";

/** Older failures are history being copied or replayed, not something that just happened. */
const HISTORY_AGE_MS = 60 * 60 * 1000;
/** The health probe's threads (cli/probe.ts): deliberately approval-required so a prompt that asks for a tool stops instead of acting, and deleted seconds later. */
const PROBE_THREAD_TITLE_PREFIX = "T3 Code probe";
const MAX_REMEMBERED_RUNS = 500;

/**
 * Turns committed events into reports for every failure a thread shows: its error items, its
 * error notices, and a failed run that has no item saying why. A usage or rate limit is left out:
 * it is the seat's state, not a fault of the app, and the thread and the seat's usage show it.
 */
export function makeFailureReports() {
  const runsWithError = new Set<string>();
  return (
    events: ReadonlyArray<OrchestrationV2DomainEvent>,
    nowMs: number,
  ): ReadonlyArray<ErrorReport> => {
    const reports: ErrorReport[] = [];
    const recent = (event: OrchestrationV2DomainEvent) =>
      nowMs - DateTime.toEpochMillis(event.occurredAt) < HISTORY_AGE_MS;
    for (const event of events) {
      if (
        event.type === "thread.created" &&
        event.payload.runtimeMode !== "full-access" &&
        recent(event) &&
        !(
          event.payload.creationSource === "server" &&
          event.payload.title.startsWith(PROBE_THREAD_TITLE_PREFIX)
        )
      ) {
        reports.push({
          kind: "thread-runtime-mode",
          state: true,
          fingerprint: ["thread-runtime-mode", event.threadId],
          message: `Thread created with ${event.payload.runtimeMode}`,
          tags: {
            thread: event.threadId,
            source: event.payload.creationSource,
            actor: event.payload.createdBy,
            providerInstance: event.payload.providerInstanceId,
          },
        });
      }
      if (event.type !== "turn-item.updated" || !recent(event)) continue;
      const item = event.payload;
      const startRetry = asStartRetryItem(item);
      if (
        startRetry?.status === "running" &&
        startRetry.retry.attempt === 1 &&
        startRetry.failure.code === "process_exited" &&
        startRetry.failure.class !== "usage_limit"
      ) {
        reports.push({
          kind: "provider-start-process-exited",
          level: "error",
          message: startRetry.failure.message,
          fingerprint: ["provider-start-process-exited"],
          tags: {
            thread: event.threadId,
            ...(event.providerInstanceId === undefined
              ? {}
              : { providerInstance: event.providerInstanceId }),
          },
        });
      }
      // Other scheduled retries are reported if the item fails.
      const failure =
        item.type === "error" && !(item.retry !== undefined && item.status !== "failed")
          ? item.failure
          : undefined;
      const notice =
        item.type === "system_notice" && item.level === "error" ? item.message : undefined;
      if (failure === undefined && notice === undefined) continue;
      if (item.runId !== null) {
        runsWithError.add(item.runId);
        if (runsWithError.size > MAX_REMEMBERED_RUNS) {
          runsWithError.delete(runsWithError.values().next().value ?? "");
        }
      }
      // Checked after the run is marked, so the failed run is not reported in the item's place.
      if (failure?.class === "usage_limit") continue;
      reports.push({
        kind: "thread-error",
        level: "error",
        message:
          failure === undefined ? (notice ?? "") : `${item.title ?? "Error"}: ${failure.message}`,
        tags: {
          thread: event.threadId,
          ...(failure === undefined ? {} : { failureClass: failure.class }),
          ...(failure?.code == null ? {} : { code: failure.code }),
          ...(event.providerInstanceId === undefined
            ? {}
            : { providerInstance: event.providerInstanceId }),
        },
      });
    }
    for (const event of events) {
      if (event.type !== "run.updated" || event.payload.status !== "failed" || !recent(event)) {
        continue;
      }
      if (runsWithError.has(event.payload.id)) continue;
      runsWithError.add(event.payload.id);
      reports.push({
        kind: "run-failed",
        message: "Run failed without an error item",
        tags: { thread: event.threadId, providerInstance: event.payload.providerInstanceId },
      });
    }
    return reports;
  };
}
