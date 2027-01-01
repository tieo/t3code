import { type SubagentRequestAwareness, subagentUserWait } from "@t3tools/shared/agentAwareness";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type { AgentAwarenessThread } from "../orchestration-v2/ProjectionStore.ts";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";

interface SubagentRequest {
  readonly topLevelThreadId: ThreadId;
  readonly requestId: string;
}

const waitingUser = (thread: AgentAwarenessThread | null) =>
  thread !== null && thread.archivedAt === null ? subagentUserWait(thread) : null;

/**
 * Subagents that wait on the user, by the top-level thread that announces the wait. Every
 * listener that alerts on a thread's awareness (the relay, Web Push) keeps one of these.
 * Its helpers are untraced: they run per event inside the caller's own span.
 */
export function makeSubagentRequestTracker<E>(input: {
  readonly readAwarenessThread: (
    threadId: ThreadId,
  ) => Effect.Effect<AgentAwarenessThread | null, E>;
  /** Re-evaluates a top-level thread whose child started or stopped waiting. */
  readonly enqueueTopLevel: (threadId: ThreadId) => Effect.Effect<void>;
}) {
  const subagentRequests = new Map<ThreadId, SubagentRequest>();

  const findTopLevelThreadId = Effect.fnUntraced(function* (child: AgentAwarenessThread) {
    const seen = new Set<ThreadId>([child.id]);
    let current: AgentAwarenessThread | null = child;
    while (
      current?.lineage.relationshipToParent === "subagent" ||
      current?.lineage.sideChat === true
    ) {
      const parentId: ThreadId | null = current.lineage.parentThreadId;
      if (parentId === null || seen.has(parentId)) return null;
      seen.add(parentId);
      current = yield* input.readAwarenessThread(parentId);
    }
    return current?.id ?? null;
  });

  const track = Effect.fnUntraced(function* (
    threadId: ThreadId,
    threadShell: AgentAwarenessThread | null,
  ) {
    const requestId = waitingUser(threadShell)?.id;
    const previous = subagentRequests.get(threadId);
    // An unchanged wait still republishes its parent: a relink catch-up reaches it only here.
    if (threadShell === null || requestId === undefined) {
      if (previous === undefined) return;
      subagentRequests.delete(threadId);
      yield* input.enqueueTopLevel(previous.topLevelThreadId);
      return;
    }
    const topLevelThreadId =
      previous?.topLevelThreadId ?? (yield* findTopLevelThreadId(threadShell));
    if (topLevelThreadId === null) return;
    subagentRequests.set(threadId, { topLevelThreadId, requestId });
    yield* input.enqueueTopLevel(topLevelThreadId);
  });

  // The map can miss a child's update while publishing is off or the relay is
  // unlinked, so each waiting child is re-read before its parent is published.
  const currentFor = Effect.fnUntraced(function* (topLevelThreadId: ThreadId) {
    let pending: SubagentRequestAwareness | null = null;
    for (const [childId, entry] of subagentRequests) {
      if (entry.topLevelThreadId !== topLevelThreadId) continue;
      const child = yield* input.readAwarenessThread(childId);
      const wait = waitingUser(child);
      if (child === null || wait === null) {
        subagentRequests.delete(childId);
        continue;
      }
      if (wait.id !== entry.requestId)
        subagentRequests.set(childId, { ...entry, requestId: wait.id });
      // The newest wait is the one to announce.
      if (pending === null || DateTime.isGreaterThan(child.updatedAt, pending.updatedAt)) {
        pending = {
          requestId: wait.id,
          updatedAt: child.updatedAt,
          waitsForInput: wait.waitsForInput,
        };
      }
    }
    return pending;
  });

  return { track, currentFor };
}
