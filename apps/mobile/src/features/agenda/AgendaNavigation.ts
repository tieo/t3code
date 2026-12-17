import { StackActions, useNavigation } from "@react-navigation/native";
import type { AgendaBlockedTarget } from "@t3tools/client-runtime/state/agenda-stage-v3";
import { AuthOrchestrationReadScope, ThreadId, type EnvironmentId } from "@t3tools/contracts";
import { readEnvironmentScope } from "../../state/session";
import { startOpeningEnvironmentThread } from "../../state/threads";

/** Opens a thread from an Agenda chip; back returns to the same scroll. */
export function useOpenAgendaThread() {
  const navigation = useNavigation();
  return (environmentId: EnvironmentId, threadId: string) => {
    if (!readEnvironmentScope(environmentId, AuthOrchestrationReadScope)) return;
    startOpeningEnvironmentThread(environmentId, ThreadId.make(threadId));
    navigation.dispatch(StackActions.push("Thread", { environmentId, threadId }));
  };
}

/** The thread a blocked chip or ETA quote names, if it names one. */
export function agendaTargetThread(target: AgendaBlockedTarget) {
  if (target.kind === "thread") return target.threadId;
  if (target.kind === "quote") return target.quote.threadId;
  return null;
}
