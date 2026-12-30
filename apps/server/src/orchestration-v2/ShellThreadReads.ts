import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Request from "effect/Request";
import * as RequestResolver from "effect/RequestResolver";

import * as ThreadManagementService from "./ThreadManagementService.ts";
import { ThreadId } from "@t3tools/contracts/baseSchemas";

/** Events whose shells stay shared; a burst wider than this reads some of them again. */
const SHARED_EVENTS = 256;

type ThreadShellRead = ReturnType<
  ThreadManagementService.ThreadManagementService["Service"]["getThreadShell"]
>;

interface ShellRead extends Request.Request<
  Effect.Success<ThreadShellRead>,
  Effect.Error<ThreadShellRead>
> {
  readonly _tag: "ShellRead";
  readonly threadId: ThreadId;
}
const ShellRead = Request.tagged<ShellRead>("ShellRead");

export class ShellThreadReads extends Context.Service<
  ShellThreadReads,
  {
    /** The thread's shell read after the event at `sequence`, one read for every subscriber. */
    readonly afterEvent: (threadId: ThreadId, sequence: number) => ThreadShellRead;
  }
>()("t3/orchestration-v2/ShellThreadReads") {}

export const layer = Layer.effect(
  ShellThreadReads,
  Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    // Threads asked for together, as one event group's are, share one snapshot read.
    const resolver = RequestResolver.make<ShellRead>((entries) =>
      Effect.gen(function* () {
        const threadIds = [...new Set(entries.map((entry) => entry.request.threadId))];
        const batch =
          threadIds.length > 1
            ? yield* threads.getShellSnapshot({ threadIds }).pipe(Effect.option)
            : undefined;
        if (batch?._tag === "Some") {
          const shells = new Map(
            [...batch.value.threads, ...batch.value.archivedThreads].map(
              (shell) => [shell.id, shell] as const,
            ),
          );
          for (const entry of entries) {
            entry.completeUnsafe(Exit.succeed(shells.get(entry.request.threadId) ?? null));
          }
          return;
        }
        // A failed batch can't name its thread, so each thread's own read reports which one is bad.
        const reads = new Map<
          ThreadId,
          Exit.Exit<Effect.Success<ThreadShellRead>, Effect.Error<ThreadShellRead>>
        >();
        for (const threadId of threadIds) {
          reads.set(threadId, yield* Effect.exit(threads.getThreadShell(threadId)));
        }
        for (const entry of entries) entry.completeUnsafe(reads.get(entry.request.threadId)!);
      }),
    );
    // Every shell subscriber projects each event. A later event has a higher sequence, so a shell
    // read for an earlier one never answers for it; a failed read is not kept.
    const reads = yield* Cache.makeWith(
      (key: string) =>
        Effect.request(
          ShellRead({ threadId: ThreadId.make(key.slice(key.indexOf(" ") + 1)) }),
          resolver,
        ),
      {
        capacity: SHARED_EVENTS,
        timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
      },
    );
    return ShellThreadReads.of({
      afterEvent: Effect.fn("ShellThreadReads.afterEvent")(function* (
        threadId: ThreadId,
        sequence: number,
      ) {
        return yield* Cache.get(reads, `${sequence} ${threadId}`);
      }),
    });
  }),
);
