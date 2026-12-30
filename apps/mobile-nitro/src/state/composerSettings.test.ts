import * as Option from "effect/Option";
import { describe, expect, it, onTestFinished } from "vite-plus/test";

import {
  composerSettingsAtom,
  subscribeComposerSettingsModelPicks,
  updateComposerSettings,
} from "./composerSettings.ts";
import { appAtomRegistry } from "./registry.ts";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";

const ref = { environmentId: EnvironmentId.make("environment"), threadId: ThreadId.make("thread") };
const seat = (instanceId: string): ModelSelection => ({
  instanceId: ProviderInstanceId.make(instanceId),
  model: "claude-opus-5-5",
});

function harness(initial: ModelSelection) {
  const threadModelAtom = Atom.make(initial);
  const shellAtom = Atom.map(threadModelAtom, (modelSelection) => ({ modelSelection }));
  const stateAtom = Atom.map(threadModelAtom, (modelSelection) =>
    AsyncResult.success({
      status: "live",
      snapshot: Option.some({ threads: [{ id: ref.threadId, modelSelection }] }),
    }),
  );
  onTestFinished(
    subscribeComposerSettingsModelPicks({
      threadRefsAtom: Atom.make([ref]),
      threadShellAtom: () => shellAtom as never,
      shellStateAtom: () => stateAtom as never,
      pendingThreadIdsAtom: () => Atom.make(new Set<ThreadId>()),
    }),
  );
  onTestFinished(() => updateComposerSettings(ref, () => ({})));
  return {
    moveThread: (model: ModelSelection) => appAtomRegistry.set(threadModelAtom, model),
    pick: () => appAtomRegistry.get(composerSettingsAtom(ref)).modelSelection,
  };
}

describe("composer model picks", () => {
  it("drops a pick the server replaced, so the thread's return to the old model keeps it away", () => {
    const h = harness(seat("antigravity"));
    updateComposerSettings(ref, (current) => ({ ...current, modelSelection: seat("claudeAgent") }));
    expect(h.pick()).toEqual(seat("claudeAgent"));

    h.moveThread(seat("seat-second"));
    expect(h.pick()).toBeUndefined();
    h.moveThread(seat("antigravity"));
    expect(h.pick()).toBeUndefined();
  });
});
