import { describe, expect, it, vi } from "vite-plus/test";

import { createZenTargetDraft, zenSubmitToTarget, type ZenTargetSendInput } from "./zenTargetSend";
import type { ZenTarget } from "./zenTargets";

const fresh: ZenTarget = {
  ref: null,
  newIn: { environmentId: "e", projectId: "p", modelSelection: {} } as never,
  title: "New thread in P",
  project: "P",
  state: null,
};
const input = (target: ZenTarget): ZenTargetSendInput => ({
  target,
  text: "start here",
  runtimeMode: "full-access",
  interactionMode: "default",
  timing: "after",
});

describe("zenSubmitToTarget", () => {
  it("starts one thread for a double Enter on a new thread", async () => {
    const draft = createZenTargetDraft();
    let release: (took: boolean) => void = () => {};
    const send = vi.fn(() => new Promise<boolean>((resolve) => (release = resolve)));
    const first = zenSubmitToTarget(draft, input(fresh), send);
    const second = await zenSubmitToTarget(draft, input(fresh), send);
    expect(second).toBe("busy");
    release(true);
    await first;
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("sends a retry of the same draft under the same thread and command, once it failed", async () => {
    const draft = createZenTargetDraft();
    const send = vi.fn(async (_: unknown) => false);
    await zenSubmitToTarget(draft, input(fresh), send);
    await zenSubmitToTarget(draft, input(fresh), send);
    const [a, b] = send.mock.calls.map(([call]) => call as { ids: unknown });
    expect(a?.ids).toBeDefined();
    expect(a?.ids).toEqual(b?.ids);
  });

  it("switches the target to the created thread after the send, so the next message goes there", async () => {
    const draft = createZenTargetDraft();
    const send = vi.fn(async () => true);
    const result = await zenSubmitToTarget(draft, input(fresh), send);
    if (result === "busy") throw new Error("busy");
    expect(result.took).toBe(true);
    expect(result.target?.newIn).toBeNull();
    expect(result.target?.ref?.environmentId).toBe("e");
    const calls = send.mock.calls as unknown as Array<[{ ids: { threadId: string } }]>;
    expect(result.target?.ref?.threadId).toBe(calls[0]![0].ids.threadId);
    // A message to that thread is no new thread: it carries no ids and starts nothing.
    await zenSubmitToTarget(draft, input(result.target!), send);
    const second = send.mock.calls[1] as unknown as [{ ids: unknown; target: ZenTarget }];
    expect(second[0].ids).toBeNull();
    expect(second[0].target.newIn).toBeNull();
  });
});
