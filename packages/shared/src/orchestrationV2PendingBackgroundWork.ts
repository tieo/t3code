import { type ThreadId, RunId } from "@t3tools/contracts/baseSchemas";
import {
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
  isOrchestrationV2WorkActive,
} from "@t3tools/contracts/orchestrationV2";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import * as Predicate from "effect/Predicate";

import { resolveT3McpToolId } from "./t3McpToolPresentation.ts";
import * as DateTime from "effect/DateTime";

const BACKGROUND_TURN_ITEM_TYPES = new Set<OrchestrationV2TurnItem["type"]>([
  "command_execution",
  "dynamic_tool",
  "subagent",
]);

// Plans and text streams can stay open across tool calls without executing work.
const EXECUTION_TURN_ITEM_TYPES = new Set<OrchestrationV2TurnItem["type"]>([
  ...BACKGROUND_TURN_ITEM_TYPES,
  "file_change",
  "file_search",
  "web_search",
  "compaction",
]);

// waiting is completed work awaiting checkpoints. rolled_back passes rollbackEndedBackgroundWork first.
const SETTLED_FOR_BACKGROUND_WAIT_RUN_STATUSES = new Set<OrchestrationV2Run["status"]>([
  "cancelled",
  "completed",
  "failed",
  "interrupted",
  "rolled_back",
  "waiting",
]);

export type PendingBackgroundWorkTask = OrchestrationV2PendingBackgroundTask;

export function turnItemUpdateCanEndBackgroundWork(
  item: Pick<OrchestrationV2TurnItem, "type" | "status">,
): boolean {
  return BACKGROUND_TURN_ITEM_TYPES.has(item.type) && !isOrchestrationV2WorkActive(item.status);
}

export function deriveBlockedOnThreadWait(input: {
  readonly activeRun: Pick<OrchestrationV2Run, "id" | "status"> | null;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
}): boolean {
  if (input.activeRun?.status !== "running") return false;
  let hasWait = false;
  for (const item of input.turnItems) {
    if (
      item.runId !== input.activeRun.id ||
      !EXECUTION_TURN_ITEM_TYPES.has(item.type) ||
      (item.status !== "running" && item.status !== "waiting") ||
      // App-owned rows track the child, including the child a blocking delegate is waiting for.
      (item.type === "subagent" && item.origin === "app_owned")
    ) {
      continue;
    }
    if (item.type !== "dynamic_tool") return false;
    const tool = resolveT3McpToolId(item.toolName);
    if (
      tool !== "t3_thread_wait" &&
      !(
        tool === "delegate_task" &&
        Predicate.isObject(item.input) &&
        Reflect.get(item.input, "mode") === "wait"
      )
    ) {
      return false;
    }
    hasWait = true;
  }
  return hasWait;
}

/** A provider instance's background subagent outlives its run and still calls tools. */
export function hasPendingBackgroundSubagent(
  tasks: ReadonlyArray<PendingBackgroundWorkTask> | undefined,
  providerInstanceId: OrchestrationV2ProviderThread["providerInstanceId"] | undefined,
): boolean {
  return (
    tasks?.some(
      (task) => task.kind === "subagent" && task.providerInstanceId === providerInstanceId,
    ) ?? false
  );
}

export function backgroundWorkHoldsCompletion(
  tasks: ReadonlyArray<Pick<PendingBackgroundWorkTask, "kind" | "awaited">>,
): boolean {
  return tasks.some(
    (task) => task.awaited === true || backgroundWorkKindHoldsCompletion(task.kind),
  );
}

/** A T3 job a thread started, as far as it decides whether the thread hears of it again. */
export interface ThreadJobHold {
  readonly jobId: string;
  readonly label: string | null;
  readonly running: boolean;
  /** The wake its end owes the thread: still owed, sent, none asked for, or given up. */
  readonly wake: "pending" | "sent" | "none" | "failed";
  readonly endedAtMs: number | null;
  readonly receiptOnlyOnSuccess?: boolean;
}

/** A running job, or one whose wake is still owed, starts another turn of its thread. */
export function jobHoldsCompletion(job: Pick<ThreadJobHold, "running" | "wake">): boolean {
  return job.running || job.wake === "pending";
}

/** The agent waits on work only a person can finish, such as a sign-in link, so the thread asks for input. */
export function backgroundWorkNeedsUserAction(
  tasks: ReadonlyArray<Pick<PendingBackgroundWorkTask, "needsUserAction">>,
): boolean {
  return tasks.some((task) => task.needsUserAction === true);
}

/**
 * How long work the last turn left running counts as a wait. Longer-lived work is a server or a
 * watcher, which must neither hold a thread open nor wake it on every restart.
 */
export const LAST_TURN_WAIT_HOLD_MS = 4 * 60 * 60 * 1000;

/** The turn whose work may count as a wait; endedAtMs is null while it still runs. */
export interface LastTurn {
  readonly runId: string;
  readonly endedAtMs: number | null;
  readonly receiptOnlyOnSuccess?: boolean;
}

/** A thread shell's latest run as the turn whose leftover work may count as a wait. */
export function shellLastTurn(
  shell: Pick<OrchestrationV2ThreadShell, "latestRunId" | "latestRunCompletedAt">,
): LastTurn | undefined {
  return shell.latestRunId == null
    ? undefined
    : {
        runId: shell.latestRunId,
        endedAtMs:
          shell.latestRunCompletedAt == null
            ? null
            : DateTime.toEpochMillis(shell.latestRunCompletedAt),
      };
}

/**
 * The agent expects to hear back from this work: it said it waits on it, or a command or
 * monitor is still reported pending within LAST_TURN_WAIT_HOLD_MS of the last turn ending —
 * its own turn's, or an earlier turn's reminder wakes moved past, where the pending report
 * itself is the remaining evidence and its completion notice would answer it.
 */
export function backgroundTaskOwesWake(
  task: Pick<PendingBackgroundWorkTask, "kind" | "awaited" | "runId" | "taskId">,
  lastTurn: LastTurn | undefined,
  nowMs: number,
): boolean {
  if (backgroundWorkHoldsCompletion([task])) return true;
  if (
    lastTurn === undefined ||
    task.runId === undefined ||
    isPullRequestWatchTask(task) ||
    (lastTurn.endedAtMs !== null && nowMs - lastTurn.endedAtMs >= LAST_TURN_WAIT_HOLD_MS)
  ) {
    return false;
  }
  if (task.runId === lastTurn.runId) return true;
  return task.kind === "command" || task.kind === "monitor";
}

/**
 * Whether pending work makes its thread read as waiting: work the latest turn left running
 * counts as a wait, while an earlier turn's leftover command is a server — it still owes a
 * wake under {@linkcode backgroundTaskOwesWake}, but the thread itself is done.
 */
export function backgroundTaskIsLastTurnWait(
  task: Pick<PendingBackgroundWorkTask, "kind" | "awaited" | "runId" | "taskId">,
  lastTurn: LastTurn | undefined,
  nowMs: number,
): boolean {
  if (backgroundWorkHoldsCompletion([task])) return true;
  return (
    lastTurn !== undefined &&
    task.runId !== undefined &&
    task.runId === lastTurn.runId &&
    !isPullRequestWatchTask(task) &&
    (lastTurn.endedAtMs === null || nowMs - lastTurn.endedAtMs < LAST_TURN_WAIT_HOLD_MS)
  );
}

// Commands and monitors are as often a dev server or its watchdog as a wait, so they hold
// completion only when the agent marks them awaited; backgroundTaskOwesWake adds the bounded
// last-turn case for settling and restart wakes.
function backgroundWorkKindHoldsCompletion(kind: PendingBackgroundWorkTask["kind"]): boolean {
  switch (kind) {
    case "command":
    case "monitor":
      return false;
    case "subagent":
    case "background_task":
      return true;
  }
}

const PULL_REQUEST_WATCH_TASK_ID = "pull-request-watch:";

export const isPullRequestWatchTask = (task: Pick<PendingBackgroundWorkTask, "taskId">) =>
  task.taskId.startsWith(PULL_REQUEST_WATCH_TASK_ID);

/**
 * A monitor wakes the agent once per line, so a progress wake run's completion waits for the
 * monitor to end. A pull request watch wakes only on news and holds while its checks run.
 */
export function monitorHoldsWakeCompletion(
  thread: Pick<OrchestrationV2ThreadShell, "latestRunBackgroundWake" | "pendingBackgroundTasks">,
): boolean {
  return (
    thread.latestRunBackgroundWake === true &&
    (thread.pendingBackgroundTasks ?? []).some(
      (task) => task.kind === "monitor" && !isPullRequestWatchTask(task),
    )
  );
}

type PendingBackgroundWorkRun = Pick<OrchestrationV2Run, "id" | "ordinal" | "status">;

type PendingBackgroundWorkPullRequest = Pick<
  ThreadPullRequestLink,
  "host" | "repository" | "number" | "url" | "source" | "watch"
> & {
  readonly snapshot: Pick<NonNullable<ThreadPullRequestLink["snapshot"]>, "state"> | null;
};

type PendingBackgroundWorkProviderThread = Pick<
  OrchestrationV2ProviderThread,
  "id" | "pendingBackgroundTasks" | "rollbackKeptBackgroundWork"
> & { readonly providerInstanceId?: OrchestrationV2ProviderThread["providerInstanceId"] };

type PendingBackgroundWorkTurnItem = {
  readonly id: OrchestrationV2TurnItem["id"] | string;
  readonly type: OrchestrationV2TurnItem["type"];
  readonly status: OrchestrationV2TurnItem["status"];
  readonly title: string | null;
  /** Shell readers join the owner, even when its provider thread belongs to a child app thread. */
  readonly owningProviderInstanceId?: OrchestrationV2ProviderThread["providerInstanceId"];
  readonly runId?: OrchestrationV2Run["id"] | string | null;
  readonly providerThreadId?: OrchestrationV2TurnItem["providerThreadId"] | null;
  readonly nativeItemRef?: {
    readonly nativeId: string | null;
  } | null;
  readonly input?: unknown;
  readonly output?: unknown;
  readonly updatedAt?: unknown;
  readonly monitor?: boolean | undefined;
  readonly prompt?: string | undefined;
  readonly childThreadId?: ThreadId | null;
  readonly remoteChild?: { readonly environmentId: string; readonly threadId: string } | undefined;
  readonly origin?: string;
  readonly subagentId?: string;
};

/** Follow-ups sent to one child thread, here or on a linked environment, are one agent. */
function subagentChildKey(item: PendingBackgroundWorkTurnItem): string | null {
  if (item.childThreadId != null) return item.childThreadId;
  const remote = item.remoteChild;
  return remote === undefined ? null : `${remote.environmentId}:${remote.threadId}`;
}

function isPersistentDynamicToolInput(input: unknown): boolean {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    return false;
  }
  return Reflect.get(input, "persistent") === true;
}

function descriptionFromTurnItem(item: PendingBackgroundWorkTurnItem): string | undefined {
  if (typeof item.title === "string" && item.title.trim().length > 0) {
    return item.title.trim();
  }
  if (item.type === "command_execution" && typeof item.input === "string") {
    const command = item.input.trim();
    return command.length > 0 ? command : undefined;
  }
  if (item.type === "dynamic_tool") {
    const toolName = Reflect.get(item, "toolName");
    if (typeof toolName === "string" && toolName.trim().length > 0) {
      return toolName.trim();
    }
  }
  if (item.type === "subagent" && typeof item.prompt === "string") {
    const prompt = item.prompt.trim();
    return prompt.length > 0 ? prompt : undefined;
  }
  return undefined;
}

function pendingTaskFromTurnItem(
  taskId: string,
  item: PendingBackgroundWorkTurnItem,
): PendingBackgroundWorkTask {
  const description = descriptionFromTurnItem(item);
  const named = {
    taskId,
    ...(item.runId == null ? {} : { runId: RunId.make(item.runId) }),
    ...(description === undefined ? {} : { description }),
    ...(item.runId == null ? {} : { runId: RunId.make(String(item.runId)) }),
    // Clients find the turn item by this key when the task id is not the item's.
    ...(taskId === (item.nativeItemRef?.nativeId || String(item.id))
      ? {}
      : { nativeItemId: String(item.id) }),
  };
  switch (item.type) {
    case "subagent":
      return {
        ...named,
        kind: "subagent",
        ...(item.owningProviderInstanceId === undefined
          ? {}
          : { providerInstanceId: item.owningProviderInstanceId }),
        ...(item.childThreadId == null ? {} : { childThreadId: item.childThreadId }),
      };
    case "command_execution":
      return { ...named, kind: item.monitor === true ? "monitor" : "command" };
    default:
      return { ...named, kind: "background_task" };
  }
}

function nativeTaskIdFromTurnItem(item: PendingBackgroundWorkTurnItem): string {
  // A delegated task is addressed by its task id, the one task_status and task_cancel take.
  if (item.type === "subagent" && item.origin === "app_owned" && item.subagentId) {
    return item.subagentId;
  }
  const nativeId = item.nativeItemRef?.nativeId;
  if (typeof nativeId === "string" && nativeId.length > 0) {
    return nativeId;
  }
  return String(item.id);
}

/**
 * A harness-backgrounded command (Muse bash) completes its turn item at backgrounding, then
 * reports `background_running` in each poll's output while the work itself keeps running.
 * The latest poll per session is the live one; a terminal poll supersedes earlier ones.
 */
function backgroundRunningPoll<Item extends PendingBackgroundWorkTurnItem>(
  item: Item,
): {
  readonly key: string;
  readonly command: string | null;
  readonly at: string;
} | null {
  if (item.type !== "command_execution") return null;
  let parsed: unknown = item.output;
  if (typeof parsed === "string") {
    if (!parsed.includes("background_running")) return null;
    try {
      parsed = JSON.parse(parsed) as unknown;
    } catch {
      return null;
    }
  }
  if (parsed === null || typeof parsed !== "object") return null;
  const record = parsed as Record<string, unknown>;
  if (record.execution_state !== "background_running") return null;
  const key =
    typeof record.work_id === "string" && record.work_id.length > 0
      ? record.work_id
      : record.session_id !== undefined && record.session_id !== null
        ? `session:${String(record.session_id)}`
        : null;
  if (key === null) return null;
  return {
    key,
    command:
      typeof record.command === "string" && record.command.length > 0 ? record.command : null,
    at: String(item.updatedAt ?? ""),
  };
}

function latestBackgroundRunningPolls<Item extends PendingBackgroundWorkTurnItem>(
  items: ReadonlyArray<Item>,
): ReadonlyArray<{ readonly item: Item; readonly key: string; readonly command: string | null }> {
  const latestByKey = new Map<
    string,
    {
      readonly item: Item;
      readonly key: string;
      readonly command: string | null;
      readonly at: string;
    }
  >();
  for (const item of items) {
    const poll = backgroundRunningPoll(item);
    if (poll === null) continue;
    const current = latestByKey.get(poll.key);
    if (current === undefined || poll.at >= current.at) {
      latestByKey.set(poll.key, { item, key: poll.key, command: poll.command, at: poll.at });
    }
  }
  // A terminal poll output for the same session ends the work: when the latest poll overall
  // for a session is no longer background_running, its earlier polls must not resurrect it.
  // Detect that by re-scanning: sessions whose newest item (any output) is terminal drop out.
  const newestByKey = new Map<string, { readonly at: string; readonly running: boolean }>();
  for (const item of items) {
    if (item.type !== "command_execution") continue;
    let parsed: unknown = item.output;
    if (typeof parsed === "string") {
      if (
        !parsed.includes("execution_state") &&
        !parsed.includes("work_id") &&
        !parsed.includes("session_id")
      ) {
        continue;
      }
      try {
        parsed = JSON.parse(parsed) as unknown;
      } catch {
        continue;
      }
    }
    if (parsed === null || typeof parsed !== "object") continue;
    const record = parsed as Record<string, unknown>;
    const key =
      typeof record.work_id === "string" && record.work_id.length > 0
        ? record.work_id
        : record.session_id !== undefined && record.session_id !== null
          ? `session:${String(record.session_id)}`
          : null;
    if (key === null || !latestByKey.has(key)) continue;
    const at = String(item.updatedAt ?? "");
    const current = newestByKey.get(key);
    if (current === undefined || at >= current.at) {
      newestByKey.set(key, { at, running: record.execution_state === "background_running" });
    }
  }
  // The underlying command item carries no execution_state keys once it ends
  // (plain output), so the rescan above never sees it. Link by the command
  // string the poll itself reports: a terminal command item for the same
  // command in the same run, at or after the poll, ends the derived task.
  const terminalCommands = items.filter(
    (item) =>
      item.type === "command_execution" &&
      typeof item.input === "string" &&
      !isOrchestrationV2WorkActive(item.status),
  );
  return [...latestByKey.values()]
    .filter((poll) => newestByKey.get(poll.key)?.running === true)
    .filter(
      (poll) =>
        poll.command === null ||
        !terminalCommands.some(
          (item) =>
            item.input === poll.command &&
            String(item.updatedAt ?? "") >= poll.at &&
            (item.runId === undefined ||
              item.runId === null ||
              poll.item.runId === undefined ||
              poll.item.runId === null ||
              String(item.runId) === String(poll.item.runId)),
        ),
    )
    .map(({ item, key, command }) => ({ item, key, command }));
}

/** Items Stop ends, without the pending list's settled-run gate. */
export function pendingBackgroundTurnItems<Item extends PendingBackgroundWorkTurnItem>(input: {
  readonly turnItems: ReadonlyArray<Item>;
  readonly runs?: ReadonlyArray<PendingBackgroundWorkRun>;
}): ReadonlyArray<Item> {
  const rolledBackRunIds = new Set(
    (input.runs ?? []).filter((run) => run.status === "rolled_back").map((run) => String(run.id)),
  );
  return input.turnItems.filter(
    (item) =>
      BACKGROUND_TURN_ITEM_TYPES.has(item.type) &&
      isOrchestrationV2WorkActive(item.status) &&
      !(item.type === "dynamic_tool" && isPersistentDynamicToolInput(item.input)) &&
      (item.runId === undefined ||
        item.runId === null ||
        !rolledBackRunIds.has(String(item.runId))),
  );
}

/** Rosters are not run-tied, so after a rollback only the provider can say its work still runs. */
function rollbackEndedBackgroundWork(input: {
  readonly latestRun?: PendingBackgroundWorkRun | null | undefined;
  readonly providerThreads: ReadonlyArray<PendingBackgroundWorkProviderThread>;
  readonly activeProviderThreadId?: string | null;
}): boolean {
  return (
    input.latestRun?.status === "rolled_back" &&
    input.providerThreads.find((thread) => thread.id === input.activeProviderThreadId)
      ?.rollbackKeptBackgroundWork !== true
  );
}

export function derivePendingBackgroundWork(input: {
  readonly latestRun: PendingBackgroundWorkRun | null | undefined;
  readonly providerThreads: ReadonlyArray<PendingBackgroundWorkProviderThread>;
  readonly turnItems: ReadonlyArray<PendingBackgroundWorkTurnItem>;
  readonly activeProviderThreadId?: string | null;
  readonly hasActiveRun?: boolean;
  /** Excludes rolled-back runs; optional only when the caller already filtered them, as SQL shell reads do. */
  readonly runs?: ReadonlyArray<PendingBackgroundWorkRun>;
  readonly pullRequests?: ReadonlyArray<PendingBackgroundWorkPullRequest> | undefined;
}): ReadonlyArray<PendingBackgroundWorkTask> {
  const hasActiveRun =
    input.hasActiveRun ??
    input.runs?.some(
      (run) => run.status === "preparing" || run.status === "starting" || run.status === "running",
    ) ??
    false;
  if (hasActiveRun) {
    return [];
  }
  // A rewind leaves the thread's pull request watches in place.
  if (input.latestRun == null || rollbackEndedBackgroundWork(input)) {
    return pullRequestWatchTasks(input.pullRequests);
  }
  if (!SETTLED_FOR_BACKGROUND_WAIT_RUN_STATUSES.has(input.latestRun.status)) {
    return [];
  }

  const byTaskId = new Map<string, PendingBackgroundWorkTask>();

  const providerThreads =
    input.activeProviderThreadId === undefined || input.activeProviderThreadId === null
      ? input.providerThreads
      : input.providerThreads.filter((thread) => thread.id === input.activeProviderThreadId);

  // Work reported by a provider thread that is no longer active ended with
  // that provider session (switch or replacement): its polls and open items
  // are history, not waiting work. Subagents keep counting: a child started
  // by the old provider is still owed its completion either way.
  const fromInactiveProviderThread = (item: PendingBackgroundWorkTurnItem): boolean =>
    input.activeProviderThreadId !== undefined &&
    input.activeProviderThreadId !== null &&
    item.providerThreadId !== undefined &&
    item.providerThreadId !== null &&
    String(item.providerThreadId) !== String(input.activeProviderThreadId);

  for (const providerThread of providerThreads) {
    for (const task of providerThread.pendingBackgroundTasks ?? []) {
      if (task.taskId.length === 0) {
        continue;
      }
      const existing = byTaskId.get(task.taskId);
      if (existing !== undefined) {
        if (
          existing.kind === "subagent" &&
          task.kind === "subagent" &&
          existing.childThreadId === undefined &&
          task.childThreadId != null
        ) {
          byTaskId.set(task.taskId, { ...existing, childThreadId: task.childThreadId });
        }
        continue;
      }
      const { description: rawDescription, ...named } = task;
      const description = rawDescription?.trim();
      byTaskId.set(task.taskId, {
        ...named,
        ...(task.kind === "subagent"
          ? { providerInstanceId: providerThread.providerInstanceId }
          : {}),
        ...(description === undefined || description.length === 0 ? {} : { description }),
      });
    }
  }

  const remoteChildKeyByTaskId = new Map<string, string>();
  for (const item of pendingBackgroundTurnItems(input)) {
    if (item.type !== "subagent" && fromInactiveProviderThread(item)) continue;
    const taskId = nativeTaskIdFromTurnItem(item);
    const existing = byTaskId.get(taskId);
    if (existing !== undefined) {
      if (
        existing.kind === "subagent" &&
        item.type === "subagent" &&
        existing.childThreadId === undefined &&
        !remoteChildKeyByTaskId.has(taskId)
      ) {
        if (item.childThreadId != null) {
          byTaskId.set(taskId, { ...existing, childThreadId: item.childThreadId });
        } else {
          const childKey = subagentChildKey(item);
          if (childKey !== null) {
            remoteChildKeyByTaskId.set(taskId, childKey);
          }
        }
      }
      continue;
    }

    byTaskId.set(taskId, pendingTaskFromTurnItem(taskId, item));
    const childKey = item.type === "subagent" ? subagentChildKey(item) : null;
    if (childKey !== null && item.childThreadId == null) {
      remoteChildKeyByTaskId.set(taskId, childKey);
    }
  }

  // Harness-backgrounded commands report completion on their items; only their polls'
  // background_running output shows the work is still owed.
  const rolledBackRunIds = new Set(
    (input.runs ?? []).filter((run) => run.status === "rolled_back").map((run) => String(run.id)),
  );
  for (const poll of latestBackgroundRunningPolls(input.turnItems)) {
    if (fromInactiveProviderThread(poll.item)) continue;
    if (
      poll.item.runId !== undefined &&
      poll.item.runId !== null &&
      rolledBackRunIds.has(String(poll.item.runId))
    ) {
      continue;
    }
    const task = pendingTaskFromTurnItem(poll.key, poll.item);
    const existing = byTaskId.get(poll.key);
    if (existing !== undefined) {
      // A provider-thread task for the same work may carry no runId; without
      // the poll's, owesWake cannot tie it to the last turn and the wait is lost.
      byTaskId.set(poll.key, {
        ...existing,
        ...(existing.runId === undefined && task.runId !== undefined ? { runId: task.runId } : {}),
        ...(existing.description === undefined && poll.command !== null
          ? { description: poll.command }
          : {}),
        awaited: true,
      });
      continue;
    }
    byTaskId.set(poll.key, {
      ...task,
      // A poll exists only because the agent came back to check on this work:
      // it is waiting on it, across however many reminder runs intervened.
      awaited: true,
      ...(poll.command !== null ? { description: poll.command } : {}),
    });
  }

  for (const task of pullRequestWatchTasks(input.pullRequests)) byTaskId.set(task.taskId, task);

  // Follow-up tasks can share a child thread; the pending list counts agents, not messages.
  const childKeys = new Set<string>();
  return Array.from(byTaskId.values()).filter((task) => {
    if (task.kind !== "subagent") return true;
    const childKey = task.childThreadId ?? remoteChildKeyByTaskId.get(task.taskId);
    if (childKey === undefined) return true;
    if (childKeys.has(childKey)) return false;
    childKeys.add(childKey);
    return true;
  });
}

/** Active subagents currently running on a thread, whether or not the parent run is still active. */
export function deriveRunningSubagentCount(input: {
  readonly latestRun?: PendingBackgroundWorkRun | null | undefined;
  readonly providerThreads: ReadonlyArray<PendingBackgroundWorkProviderThread>;
  readonly turnItems: ReadonlyArray<PendingBackgroundWorkTurnItem>;
  readonly activeProviderThreadId?: string | null;
  /** Excludes rolled-back runs; optional only when the caller already filtered them, as SQL shell reads do. */
  readonly runs?: ReadonlyArray<PendingBackgroundWorkRun>;
}): number {
  if (rollbackEndedBackgroundWork(input)) {
    return 0;
  }

  const byTaskId = new Map<string, string | null>();
  const providerThreads =
    input.activeProviderThreadId === undefined || input.activeProviderThreadId === null
      ? input.providerThreads
      : input.providerThreads.filter((thread) => thread.id === input.activeProviderThreadId);

  for (const providerThread of providerThreads) {
    for (const task of providerThread.pendingBackgroundTasks ?? []) {
      if (task.kind !== "subagent" || task.taskId.length === 0) {
        continue;
      }
      const existing = byTaskId.get(task.taskId);
      if (existing === undefined) {
        byTaskId.set(task.taskId, task.childThreadId ?? null);
      } else if (existing === null && task.childThreadId != null) {
        byTaskId.set(task.taskId, task.childThreadId);
      }
    }
  }

  for (const item of pendingBackgroundTurnItems(input)) {
    if (item.type !== "subagent") {
      continue;
    }
    const taskId = nativeTaskIdFromTurnItem(item);
    const existing = byTaskId.get(taskId);
    const childKey = subagentChildKey(item);
    if (existing === undefined || (existing === null && childKey !== null)) {
      byTaskId.set(taskId, childKey);
    }
  }

  const childKeys = new Set<string>();
  let count = 0;
  for (const childKey of byTaskId.values()) {
    if (childKey !== null) {
      if (childKeys.has(childKey)) continue;
      childKeys.add(childKey);
    }
    count += 1;
  }
  return count;
}

export function pullRequestWatchTaskId(
  link: Pick<ThreadPullRequestLink, "host" | "repository" | "number">,
) {
  return `${PULL_REQUEST_WATCH_TASK_ID}${link.host.toLowerCase()}/${link.repository.toLowerCase()}#${link.number}`;
}

function pullRequestWatchTasks(
  pullRequests: ReadonlyArray<PendingBackgroundWorkPullRequest> | undefined,
): Array<PendingBackgroundWorkTask> {
  return (pullRequests ?? []).flatMap((link) =>
    link.watch === undefined || link.source === "stack-dismissed"
      ? []
      : [
          {
            // Links store their normalized identity, and this id only has to be unique within the
            // thread, so it reads those fields instead of parsing the URL.
            taskId: pullRequestWatchTaskId(link),
            description: `Watching pull request #${link.number}`,
            kind: "monitor" as const,
            // Once every check finished, a person moves the PR next: the watch stays on but holds
            // nothing, unless the agent said it acts on the PR itself. A merged PR's watch holds
            // until its read wakes the agent, so settling on merge waits.
            ...(link.watch.checksPending === false &&
            link.watch.until !== "merged" &&
            link.snapshot?.state !== "merged"
              ? {}
              : { awaited: true as const }),
          },
        ],
  );
}
