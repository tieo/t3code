import type { ComposerDispatchMode } from "@t3tools/client-runtime/state/composer-dispatch";
import type { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { create } from "zustand";

import type { ComposerSubmissionIntent } from "../../composer-logic";

/**
 * A send pressed while its environment is reconnecting. One per composer target: pressing send
 * again replaces it with the draft as it then stands. Lives outside the composer so leaving and
 * returning to the thread still flushes it once the environment is back.
 */
export interface OfflineQueuedComposerSend {
  readonly targetKey: string;
  readonly environmentId: EnvironmentId;
  readonly prompt: string;
  readonly dispatchMode: ComposerDispatchMode;
  readonly submissionIntent: ComposerSubmissionIntent;
  /** Confirmed held copy, used for the composer status. */
  readonly heldBackup?: OfflineBackupSend;
  /** A dropped acknowledgement can leave a held copy to reconcile with the same receipt. */
  readonly backupAttempt?: OfflineBackupSend;
}

interface OfflineBackupSend {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  readonly destination: string;
}

const useOfflineQueuedSendStore = create<{
  readonly byTargetKey: Readonly<Record<string, OfflineQueuedComposerSend>>;
}>(() => ({ byTargetKey: {} }));

export function enqueueOfflineComposerSend(send: OfflineQueuedComposerSend): void {
  useOfflineQueuedSendStore.setState((state) => ({
    byTargetKey: { ...state.byTargetKey, [send.targetKey]: send },
  }));
}

export function getOfflineQueuedComposerSend(targetKey: string): OfflineQueuedComposerSend | null {
  return useOfflineQueuedSendStore.getState().byTargetKey[targetKey] ?? null;
}

export function cancelOfflineComposerSend(targetKey: string): void {
  useOfflineQueuedSendStore.setState((state) => {
    if (!(targetKey in state.byTargetKey)) return state;
    const byTargetKey = { ...state.byTargetKey };
    delete byTargetKey[targetKey];
    return { byTargetKey };
  });
}

/**
 * Removes and returns the queued send for `targetKey`, but only the entry still queued: a send
 * pressed again meanwhile replaces it, and the replacement must survive this flush attempt.
 */
export function takeOfflineComposerSend(
  targetKey: string,
  expected: OfflineQueuedComposerSend,
): OfflineQueuedComposerSend | null {
  const current = getOfflineQueuedComposerSend(targetKey);
  if (current !== expected) return null;
  cancelOfflineComposerSend(targetKey);
  return current;
}

export function useOfflineQueuedComposerSend(targetKey: string): OfflineQueuedComposerSend | null {
  return useOfflineQueuedSendStore((state) => state.byTargetKey[targetKey] ?? null);
}
