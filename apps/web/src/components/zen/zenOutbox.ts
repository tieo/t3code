import type { PendingUserInputAnswer } from "@t3tools/client-runtime/state/pending-user-input";
import type {
  CommandId,
  EnvironmentId,
  MessageId,
  ProviderInteractionMode,
  RuntimeMode,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { resolveStorage } from "~/lib/storage";

interface ZenOutboxBase {
  readonly id: string;
  /** Sent with every try, so a retry or a second window replays the first delivery. */
  readonly commandId: CommandId;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly itemKey: string;
  readonly queuedAt: string;
}

/** An answer or a message given in Zen while its machine was offline, sent once it is back. */
export type ZenOutboxEntry =
  | (ZenOutboxBase & {
      readonly kind: "answer";
      readonly requestId: RuntimeRequestId;
      readonly answers: Readonly<Record<string, PendingUserInputAnswer>>;
      /** The typed answer, shown while it waits; absent for a picked option. */
      readonly text?: string;
    })
  | (ZenOutboxBase & {
      readonly kind: "message";
      readonly messageId: MessageId;
      readonly text: string;
      readonly runtimeMode: RuntimeMode;
      readonly interactionMode: ProviderInteractionMode;
    });

interface ZenOutboxState {
  readonly entries: Readonly<Record<string, ZenOutboxEntry>>;
}

// Kept on the device, so an answer given offline survives a reload before the machine is back.
export const useZenOutbox = create<ZenOutboxState>()(
  persist(() => ({ entries: {} }), {
    name: "t3code:zen-outbox:v1",
    storage: createJSONStorage(() =>
      resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined),
    ),
  }),
);

/** One queued answer per request: answering again offline replaces it. */
export function zenOutboxAnswerId(environmentId: EnvironmentId, requestId: RuntimeRequestId) {
  return `answer:${environmentId}:${requestId}`;
}

export function queueZenOutbox(entry: ZenOutboxEntry) {
  useZenOutbox.setState((state) => ({ entries: { ...state.entries, [entry.id]: entry } }));
}

export function removeZenOutbox(id: string) {
  useZenOutbox.setState((state) => {
    if (!(id in state.entries)) return state;
    const entries = { ...state.entries };
    delete entries[id];
    return { entries };
  });
}
