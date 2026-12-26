import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "vite-plus/test";

import {
  cancelOfflineComposerSend,
  enqueueOfflineComposerSend,
  getOfflineQueuedComposerSend,
  takeOfflineComposerSend,
  type OfflineQueuedComposerSend,
} from "./offlineQueuedSend";

const environmentId = EnvironmentId.make("environment-offline-queue");

function queued(prompt: string): OfflineQueuedComposerSend {
  return {
    targetKey: "thread-target",
    environmentId,
    prompt,
    dispatchMode: "auto",
    submissionIntent: "foreground",
  };
}

it("queues one send per target, replaces it on a later press, and only takes the entry still queued", () => {
  using _queue = {
    [Symbol.dispose]: () => cancelOfflineComposerSend("thread-target"),
  };

  enqueueOfflineComposerSend(queued("first"));
  const first = getOfflineQueuedComposerSend("thread-target");
  expect(first?.prompt).toBe("first");

  // Pressing send again while still offline replaces the queued snapshot.
  enqueueOfflineComposerSend(queued("second"));
  expect(takeOfflineComposerSend("thread-target", first!)).toBeNull();
  expect(getOfflineQueuedComposerSend("thread-target")?.prompt).toBe("second");

  const second = getOfflineQueuedComposerSend("thread-target")!;
  expect(takeOfflineComposerSend("thread-target", second)).toEqual(second);
  expect(getOfflineQueuedComposerSend("thread-target")).toBeNull();
  expect(takeOfflineComposerSend("thread-target", second)).toBeNull();
});

it("cancelling one target leaves other targets queued", () => {
  using _queue = {
    [Symbol.dispose]: () => {
      cancelOfflineComposerSend("thread-target");
      cancelOfflineComposerSend("other-target");
    },
  };
  enqueueOfflineComposerSend(queued("mine"));
  enqueueOfflineComposerSend({ ...queued("other"), targetKey: "other-target" });

  cancelOfflineComposerSend("thread-target");

  expect(getOfflineQueuedComposerSend("thread-target")).toBeNull();
  expect(getOfflineQueuedComposerSend("other-target")?.prompt).toBe("other");
});
