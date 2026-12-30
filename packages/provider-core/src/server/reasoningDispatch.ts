import { isReasoningOptionId } from "@t3tools/shared/reasoningDefault";
import type * as Effect from "effect/Effect";
import type { EventNdjsonLogger } from "./ProviderEventLoggers.ts";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { RunAttemptId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";

export type ReasoningDispatchEntry = "root" | "delegated" | "linked-worker" | "native-child";
export type ReasoningDispatchOperation = "start" | "resume" | "compact";
export type ReasoningDispatchReport = (input: {
  readonly resolved: string | undefined;
  readonly result?: "blocked";
  readonly boundary?: "submitted" | "provider-reported";
}) => Effect.Effect<void>;

const reasoningLevels = new Set([
  "none",
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
  "adaptive",
]);

function boundedEffort(value: string | undefined): string {
  const level = value?.toLowerCase();
  return level !== undefined && reasoningLevels.has(level) ? level : "unavailable";
}

export function requestedReasoningEffort(selection: ModelSelection): string | undefined {
  const effort = selection.options?.find(
    (option) => isReasoningOptionId(option.id) && typeof option.value === "string",
  )?.value;
  return typeof effort === "string" ? effort : undefined;
}

export function writeReasoningDispatch(
  logger: EventNdjsonLogger,
  receipt: {
    readonly driver: ProviderDriverKind;
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly attemptId: RunAttemptId;
    readonly nativeChildId?: string;
    readonly entryPath: ReasoningDispatchEntry;
    readonly operation: ReasoningDispatchOperation;
    readonly boundary: "submitted" | "provider-reported" | "runtime-dispatch";
    readonly requested?: string | undefined;
    readonly resolved?: string | undefined;
    readonly result?: "blocked";
  },
): Effect.Effect<void> {
  const requested = boundedEffort(receipt.requested);
  const resolved = boundedEffort(receipt.resolved);
  const nativeChildId = receipt.nativeChildId;
  const hasNativeChildId =
    nativeChildId !== undefined && /^[a-zA-Z0-9:_-]{1,128}$/.test(nativeChildId);
  return logger.write(
    {
      type: "reasoning_effort.dispatch",
      version: 1,
      driver: receipt.driver,
      runId: receipt.runId,
      attemptId: receipt.attemptId,
      ...(hasNativeChildId ? { nativeChildId } : {}),
      entryPath: receipt.entryPath,
      operation: receipt.operation,
      boundary: receipt.boundary,
      requested,
      resolved,
      result:
        receipt.result ??
        (requested !== "unavailable" && resolved !== "unavailable" && requested !== resolved
          ? "clamped"
          : "dispatched"),
    },
    receipt.threadId,
  );
}
