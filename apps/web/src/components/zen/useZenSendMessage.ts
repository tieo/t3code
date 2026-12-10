import { CommandId, MessageId, type ScopedThreadRef } from "@t3tools/contracts";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts";

import { randomUUID } from "~/lib/utils";
import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";

export type ZenSendTiming = "after" | "interrupt";

/**
 * Writes a message to any thread from Zen, apart from the card's own reply: a correction of a
 * sent answer, or a message to another session. The result says whether the machine took it.
 */
export function useZenSendMessage() {
  const options = { reportFailure: false } as const;
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, options);
  const interruptTurn = useOrchestrationCommand(threadEnvironment.interruptTurn, options);
  return async (input: {
    readonly thread: ScopedThreadRef;
    readonly text: string;
    readonly runtimeMode: RuntimeMode;
    readonly interactionMode: ProviderInteractionMode;
    readonly timing: ZenSendTiming;
  }): Promise<boolean> => {
    const { thread } = input;
    if (input.timing === "interrupt") {
      const stopped = await interruptTurn({
        environmentId: thread.environmentId,
        input: { threadId: thread.threadId },
      });
      if (stopped._tag === "Failure") return false;
    }
    const result = await startTurn({
      environmentId: thread.environmentId,
      input: {
        commandId: CommandId.make(randomUUID()),
        threadId: thread.threadId,
        message: {
          messageId: MessageId.make(randomUUID()),
          role: "user",
          text: input.text,
          attachments: [],
        },
        runtimeMode: input.runtimeMode,
        interactionMode: input.interactionMode,
        dispatchMode: "auto",
        createdAt: new Date().toISOString(),
        resendAfterSocketLoss: false,
      },
    });
    return result._tag !== "Failure";
  };
}
