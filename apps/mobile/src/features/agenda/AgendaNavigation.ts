import { StackActions, useNavigation } from "@react-navigation/native";
import type { AgendaBlockedTarget } from "@t3tools/client-runtime/state/agenda-stage-v3";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { readEnvironmentScope } from "../../state/session";
import { startOpeningEnvironmentThread } from "../../state/threads";
import { requestThreadMessageJump } from "@t3tools/client-runtime/thread-message-jump";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { MessageId, ThreadId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";

/**
 * Opens a thread from an Agenda chip, at a message when one is named: the thread's own jump
 * loads history until the message is in the feed and scrolls to it. Back returns to the same
 * scroll.
 */
export function useOpenAgendaThread() {
  const navigation = useNavigation();
  return (environmentId: EnvironmentId, threadId: string, messageId?: string | null) => {
    if (!readEnvironmentScope(environmentId, AuthOrchestrationReadScope)) return;
    const thread = ThreadId.make(threadId);
    startOpeningEnvironmentThread(environmentId, thread);
    if (messageId) {
      requestThreadMessageJump(scopedThreadKey(environmentId, thread), MessageId.make(messageId));
    }
    navigation.dispatch(StackActions.push("Thread", { environmentId, threadId }));
  };
}

/** The thread, and the message in it, that a blocked chip or ETA quote names. */
export function agendaTargetRef(target: AgendaBlockedTarget) {
  if (target.kind === "thread") return { threadId: target.threadId, messageId: null };
  if (target.kind === "quote") {
    return { threadId: target.quote.threadId, messageId: target.quote.messageId };
  }
  return null;
}
