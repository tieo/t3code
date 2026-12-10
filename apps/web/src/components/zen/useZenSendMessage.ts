import {
  CommandId,
  DEFAULT_RUNTIME_MODE,
  MessageId,
  type OrchestrationV2ZenFollowUp,
  type ProviderInteractionMode,
  type RuntimeMode,
  type ScopedThreadRef,
} from "@t3tools/contracts";

import { newThreadId, randomUUID } from "~/lib/utils";
import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import type { ZenStartIds } from "./zenTargetSend";
import type { ZenTarget } from "./zenTargets";

export type ZenSendTiming = "after" | "interrupt";

const TITLE_LENGTH = 60;

/**
 * Writes a message to any thread from Zen, apart from the card's own reply: a correction of a
 * sent answer, a message to another session, or the first message of a new thread in a project,
 * started as the composer starts one. The result says whether the machine took it.
 */
export function useZenSendMessage() {
  const options = { reportFailure: false } as const;
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, options);
  const interruptTurn = useOrchestrationCommand(threadEnvironment.interruptTurn, options);
  return async (input: {
    readonly thread: ScopedThreadRef | null;
    /** Set for a new thread in a project instead of a session. */
    readonly newIn: ZenTarget["newIn"];
    readonly text: string;
    readonly runtimeMode: RuntimeMode;
    readonly interactionMode: ProviderInteractionMode;
    readonly timing: ZenSendTiming;
    /** For a new thread: the ids it starts under, kept across a retry of the same draft. */
    readonly ids?: ZenStartIds | null;
    /** Set for a follow-up asked from a Zen card: the card it is about. */
    readonly zenFollowUp?: OrchestrationV2ZenFollowUp;
  }): Promise<boolean> => {
    const { thread, newIn } = input;
    const createdAt = new Date().toISOString();
    const message = {
      messageId: MessageId.make(randomUUID()),
      role: "user" as const,
      text: input.text,
      attachments: [],
    };
    if (newIn !== null) {
      const title = input.text.trim().slice(0, TITLE_LENGTH) || input.text;
      const result = await startTurn({
        environmentId: newIn.environmentId,
        input: {
          commandId: input.ids?.commandId ?? CommandId.make(randomUUID()),
          threadId: input.ids?.threadId ?? newThreadId(),
          message,
          runtimeMode: DEFAULT_RUNTIME_MODE,
          interactionMode: input.interactionMode,
          dispatchMode: "auto",
          titleSeed: title,
          bootstrap: {
            createThread: {
              projectId: newIn.projectId,
              title,
              modelSelection: newIn.modelSelection,
              runtimeMode: DEFAULT_RUNTIME_MODE,
              interactionMode: input.interactionMode,
              branch: null,
              worktreePath: null,
              createdAt,
            },
          },
          createdAt,
          resendAfterSocketLoss: false,
        },
      });
      return result._tag !== "Failure";
    }
    if (thread === null) return false;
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
        message:
          input.zenFollowUp === undefined
            ? message
            : { ...message, zenFollowUp: input.zenFollowUp },
        runtimeMode: input.runtimeMode,
        interactionMode: input.interactionMode,
        dispatchMode: "auto",
        createdAt,
        resendAfterSocketLoss: false,
      },
    });
    return result._tag !== "Failure";
  };
}
