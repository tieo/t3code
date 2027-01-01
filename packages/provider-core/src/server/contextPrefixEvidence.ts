// oxlint-disable effecttsgo/node-builtin-import -- Synchronous hashing handles bounded text already held by the adapter.
import * as NodeCrypto from "node:crypto";

import * as Effect from "effect/Effect";

import type { EventNdjsonLogger } from "./ProviderEventLoggers.ts";
import type { ProviderAdapterTurnInput } from "./ProviderAdapter.ts";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";

const MAX_COMPONENT_BYTES = 512 * 1_024;
const MAX_COMPONENT_PARTS = 128;

const COMPONENTS = [
  "runtimeInstructions",
  "providerInstructions",
  "providerAppendInstructions",
  "appliedRuleFiles",
  "advertisedToolSchemas",
  "plugins",
  "skillCatalog",
  "loadedSkillBodies",
  "workspaceInstructions",
  "workspaceMemory",
  "handoffContext",
  "compactionContext",
] as const;

export type ContextPrefixComponent = (typeof COMPONENTS)[number];
type ObservationBoundary = "submitted" | "advertised" | "reported";
export type ContextPrefixObservation =
  | {
      readonly state: "observed";
      readonly boundary: ObservationBoundary;
      readonly bytes: number;
      readonly sha256: string;
    }
  | { readonly state: "absent"; readonly boundary: ObservationBoundary }
  | {
      readonly state: "unavailable";
      readonly reason: "provider-hidden" | "not-observed" | "over-limit";
    };

interface ContextPrefixIdentity {
  readonly driver: ProviderDriverKind;
  readonly instanceId: ProviderInstanceId;
  readonly providerSessionId: ProviderSessionId;
  readonly threadId: ThreadId;
  readonly runId: RunId | null;
  readonly attemptId: RunAttemptId | null;
  readonly receiptCorrelationId?: string;
  readonly compactionItemId?: string;
  readonly stage: "fresh-session" | "after-compaction";
  readonly reportedContextTokens?: number;
  readonly reportedContextTokenKind?: "provider-estimate";
}

export function isFreshContextPrefixTurn(turn: ProviderAdapterTurnInput): boolean {
  return (
    turn.providerTurnOrdinal === 1 && turn.nativeThreadHasTurns !== true && turn.resume !== true
  );
}

export function observeSubmittedHandoff(
  turn: ProviderAdapterTurnInput,
  submittedTexts: ReadonlyArray<string>,
): ContextPrefixObservation | undefined {
  const length = turn.inlineContextLength;
  if (length === undefined || length <= 0) return undefined;
  if (length > MAX_COMPONENT_BYTES) return { state: "unavailable", reason: "over-limit" };
  const text = turn.message.text.slice(0, length);
  return submittedTexts.some((part) => part.startsWith(text))
    ? observeContextPrefixComponent([text])
    : undefined;
}

export function observeContextPrefixComponent(
  parts: ReadonlyArray<string>,
  boundary: ObservationBoundary = "submitted",
): ContextPrefixObservation {
  if (parts.length === 0) return { state: "absent", boundary };
  if (parts.length > MAX_COMPONENT_PARTS) return { state: "unavailable", reason: "over-limit" };
  const hash = NodeCrypto.createHash("sha256");
  let bytes = 0;
  for (const part of parts) {
    if (part.length > MAX_COMPONENT_BYTES - bytes) {
      return { state: "unavailable", reason: "over-limit" };
    }
    const partBytes = Buffer.byteLength(part, "utf8");
    bytes += partBytes;
    if (bytes > MAX_COMPONENT_BYTES) return { state: "unavailable", reason: "over-limit" };
    hash.update(String(partBytes));
    hash.update(":");
    hash.update(part);
  }
  return { state: "observed", boundary, bytes, sha256: hash.digest("hex") };
}

export function contextPrefixEvidence(
  identity: ContextPrefixIdentity,
  observations: Partial<Readonly<Record<ContextPrefixComponent, ContextPrefixObservation>>>,
) {
  return {
    type: "context_prefix.observed",
    version: 1,
    scope: "t3-visible-prefix",
    driver: identity.driver,
    instanceId: identity.instanceId,
    providerSessionId: identity.providerSessionId,
    threadId: identity.threadId,
    runId: identity.runId,
    attemptId: identity.attemptId,
    ...(identity.receiptCorrelationId === undefined
      ? {}
      : { receiptCorrelationId: identity.receiptCorrelationId }),
    stage: identity.stage,
    ...(identity.compactionItemId === undefined
      ? {}
      : { compactionItemId: identity.compactionItemId }),
    ...(identity.reportedContextTokens === undefined
      ? {}
      : { reportedContextTokens: identity.reportedContextTokens }),
    ...(identity.reportedContextTokenKind === undefined
      ? {}
      : { reportedContextTokenKind: identity.reportedContextTokenKind }),
    components: Object.fromEntries(
      COMPONENTS.map((component) => {
        const observation = observations[component];
        if (observation?.state === "observed") {
          return [
            component,
            {
              state: "observed",
              boundary: observation.boundary,
              bytes: observation.bytes,
              sha256: observation.sha256,
            },
          ];
        }
        if (observation?.state === "absent") {
          return [component, { state: "absent", boundary: observation.boundary }];
        }
        return [
          component,
          {
            state: "unavailable",
            reason:
              observation?.reason ??
              (component === "providerInstructions" ? "provider-hidden" : "not-observed"),
          },
        ];
      }),
    ),
  };
}

export function makeContextPrefixReporter(
  logger: EventNdjsonLogger,
  session: Pick<ContextPrefixIdentity, "driver" | "instanceId" | "providerSessionId">,
) {
  return (
    turn: Pick<ContextPrefixIdentity, "threadId" | "runId" | "attemptId" | "receiptCorrelationId">,
    stage: ContextPrefixIdentity["stage"],
    observations: Parameters<typeof contextPrefixEvidence>[1],
    compaction?: Pick<
      ContextPrefixIdentity,
      "compactionItemId" | "reportedContextTokens" | "reportedContextTokenKind"
    >,
  ) =>
    Effect.suspend(() =>
      logger.write(
        contextPrefixEvidence(
          {
            ...session,
            threadId: turn.threadId,
            runId: turn.runId,
            attemptId: turn.attemptId,
            ...(turn.receiptCorrelationId === undefined
              ? {}
              : { receiptCorrelationId: turn.receiptCorrelationId }),
            stage,
            ...compaction,
          },
          observations,
        ),
        turn.threadId,
      ),
    );
}
