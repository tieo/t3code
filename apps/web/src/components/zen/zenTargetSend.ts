import {
  CommandId,
  type EnvironmentId,
  type ProviderInteractionMode,
  type RuntimeMode,
  type ThreadId,
} from "@t3tools/contracts";

import { newThreadId, randomUUID } from "~/lib/utils";
import type { ZenSendTiming } from "./useZenSendMessage";
import type { ZenTarget } from "./zenTargets";

/** The thread and command a new thread is started under; one pair per draft, so a retry is the same start. */
export interface ZenStartIds {
  readonly threadId: ThreadId;
  readonly commandId: CommandId;
}

export interface ZenTargetDraft {
  inFlight: boolean;
  ids: ZenStartIds | null;
}

export const createZenTargetDraft = (): ZenTargetDraft => ({ inFlight: false, ids: null });

export interface ZenTargetSendInput {
  readonly target: ZenTarget;
  readonly text: string;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  readonly timing: ZenSendTiming;
}

export type ZenTargetSendCall = ZenTargetSendInput & { readonly ids: ZenStartIds | null };

/**
 * Sends to the picked target. Only one send is in flight per draft, so a double Enter starts one
 * thread; a retry after a failure keeps the draft's ids, so it is the same start. Once a new
 * thread was started, the target becomes that thread and the next message goes to it.
 */
export async function zenSubmitToTarget(
  draft: ZenTargetDraft,
  input: ZenTargetSendInput,
  send: (call: ZenTargetSendCall) => Promise<boolean>,
): Promise<"busy" | { readonly took: boolean; readonly target: ZenTarget | null }> {
  if (draft.inFlight) return "busy";
  draft.inFlight = true;
  try {
    const { newIn } = input.target;
    if (newIn !== null)
      draft.ids ??= { threadId: newThreadId(), commandId: CommandId.make(randomUUID()) };
    const ids = newIn === null ? null : draft.ids;
    const took = await send({ ...input, ids });
    if (!took || newIn === null || ids === null) return { took, target: null };
    draft.ids = null;
    return {
      took,
      target: {
        ref: { environmentId: newIn.environmentId as EnvironmentId, threadId: ids.threadId },
        newIn: null,
        title: input.target.project ?? input.target.title,
        project: input.target.project,
        state: null,
      },
    };
  } finally {
    draft.inFlight = false;
  }
}
