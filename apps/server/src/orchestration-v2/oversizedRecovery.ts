import { isOversizedProviderRequest } from "@t3tools/provider-core/server/failure";
import {
  latestExecutedRun,
  latestRootProviderFailure,
} from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";

import { turnItemsSinceContextBoundary } from "./contextBoundary.ts";
import {
  historicalMessage,
  renderHistory,
  selectHistory,
} from "@t3tools/provider-core/server/handoffBudget";
import { CommandId, MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Command,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";

const OVERSIZED_RECOVERY_PREFIX = "oversized-recover:";

const DIGEST_BYTES = 48_000;
const REQUEST_CHARS = 16_000;

export type OversizedRecoveryLevel = 1 | 2;

/** 0 for a run the user or an agent started; 1 and 2 for the runs this recovery started. */
export function oversizedRecoveryLevelOf(userMessageId: string): 0 | OversizedRecoveryLevel {
  const match = /^oversized-recover:([12]):/u.exec(userMessageId);
  return match === null ? 0 : (Number(match[1]) as OversizedRecoveryLevel);
}

/**
 * The same failure after a recovery changes the approach: level 1 keeps a text digest of the
 * conversation, level 2 only the latest request. After level 2 nothing is left to drop.
 */
export function nextOversizedRecoveryLevel(
  failedRunUserMessageId: string,
): OversizedRecoveryLevel | null {
  const level = oversizedRecoveryLevelOf(failedRunUserMessageId);
  return level === 2 ? null : ((level + 1) as OversizedRecoveryLevel);
}

const isRecoveryPrompt = (item: OrchestrationV2TurnItem) =>
  item.type === "user_message" && item.messageId.startsWith(OVERSIZED_RECOVERY_PREFIX);

const LEVEL_INTROS = {
  1: "This thread's earlier conversation was too large for the provider's request limit, so it continues in a fresh session. A text-only digest of that conversation follows; images and attachments are left out. Continue with the request at the end.",
  2: "This thread's request was too large for the provider's request limit even after a digest, so only the latest request follows. Images, attachments and earlier conversation are left out. Continue with it.",
} as const;

/** Null when the thread holds no user request to carry over. */
export function oversizedRecoveryPrompt(
  level: OversizedRecoveryLevel,
  conversation: ReadonlyArray<OrchestrationV2TurnItem>,
): string | null {
  const items = conversation.filter((item) => !isRecoveryPrompt(item));
  const request = items.findLast((item) => item.type === "user_message");
  if (request === undefined || request.type !== "user_message") return null;
  const requestText =
    request.text.length <= REQUEST_CHARS
      ? request.text
      : `${request.text.slice(0, REQUEST_CHARS).replace(/[\uD800-\uDBFF]$/u, "")}\n[request shortened]`;
  const sections: Array<string> = [LEVEL_INTROS[level]];
  if (level === 1) {
    const earlier = items.filter(
      (item) =>
        item.ordinal < request.ordinal &&
        (item.type === "user_message" ||
          item.type === "assistant_message" ||
          item.type === "proposed_plan"),
    );
    const selected = selectHistory({
      messages: earlier.flatMap((item) => {
        const message = historicalMessage(item);
        return message === null ? [] : [message];
      }),
      coverage: "Earlier conversation of this thread, newest items kept first.",
      budget: DIGEST_BYTES,
    });
    if (selected.messages.length > 0)
      sections.push(renderHistory(selected.messages, selected.context));
  }
  sections.push(`Request:\n${requestText}`);
  return sections.join("\n\n");
}

export const OVERSIZED_RECOVERY_ITEM_TYPES = [
  "user_message",
  "assistant_message",
  "proposed_plan",
  "error",
] as const;

export type OversizedRecoveryPlan =
  | { readonly type: "give-up"; readonly runId: string }
  | { readonly type: "dispatch"; readonly command: OrchestrationV2Command };

/** What to do for a thread's records: null when its latest run is not an oversized failure to recover. */
export function oversizedRecoveryPlan(input: {
  readonly thread: {
    readonly id: ThreadId;
    readonly archivedAt: DateTime.Utc | null;
    readonly deletedAt?: DateTime.Utc | null | undefined;
    readonly settledOverride?: string | null;
    readonly snoozedUntil?: DateTime.Utc | null | undefined;
  };
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly runtimeRequests: ReadonlyArray<{ readonly status: string }>;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly stopRequested: boolean;
  readonly now: DateTime.Utc;
}): OversizedRecoveryPlan | null {
  const { thread } = input;
  const failed = latestExecutedRun(input.runs);
  if (
    failed === null ||
    failed.status !== "failed" ||
    !isOversizedProviderRequest(latestRootProviderFailure(failed, input.turnItems)) ||
    thread.archivedAt !== null ||
    thread.deletedAt != null ||
    thread.settledOverride === "settled" ||
    (thread.snoozedUntil != null && DateTime.isGreaterThan(thread.snoozedUntil, input.now)) ||
    input.runtimeRequests.some((request) => request.status === "pending") ||
    input.stopRequested
  )
    return null;
  const level = nextOversizedRecoveryLevel(failed.userMessageId);
  if (level === null) return { type: "give-up", runId: failed.id };
  const text = oversizedRecoveryPrompt(
    level,
    // Recovery runs are fresh sessions but carry the conversation forward, so they set no boundary.
    turnItemsSinceContextBoundary({
      runs: input.runs.map((run) =>
        oversizedRecoveryLevelOf(run.userMessageId) === 0 ? run : { ...run, freshContext: false },
      ),
      turnItems: input.turnItems,
    }).turnItems,
  );
  if (text === null) return null;
  const id = `${OVERSIZED_RECOVERY_PREFIX}${level}:${thread.id}:${failed.id}`;
  return {
    type: "dispatch",
    command: {
      type: "message.dispatch",
      commandId: CommandId.make(id),
      messageId: MessageId.make(id),
      threadId: thread.id,
      text,
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      freshContext: true,
      createdBy: "agent",
      creationSource: "server",
    },
  };
}
