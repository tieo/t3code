import { EnvironmentId, ThreadId, WS_METHODS } from "@t3tools/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";
import * as Layer from "effect/Layer";
import * as Effect from "effect/Effect";
import { it, expect, vi } from "vite-plus/test";
import { EnvironmentRegistry } from "../connection/registry.ts";
import { createNativeSessionEditor } from "./sessionEditor.ts";

const rpc = vi.hoisted(() => vi.fn());
vi.mock(
  import("./runtime.ts"),
  () =>
    ({
      createEnvironmentRpcCommand: (_runtime: unknown, method: { tag: string }) => method.tag,
      runAtomCommand: (_registry: unknown, method: string, { input }: { input: unknown }) =>
        Promise.resolve({ _tag: "Success", value: rpc(method, input) }),
    }) as never,
);

it("an armed native edit stays reachable after virtualization removes the original message", async () => {
  const registry = AtomRegistry.make();
  const host = createNativeSessionEditor(
    Atom.runtime(Layer.effect(EnvironmentRegistry, Effect.die("Unexpected host connection"))),
    registry,
  );
  const scope = { threadId: ThreadId.make("thread"), environmentId: EnvironmentId.make("host") };
  const editor = host.forThread(scope);
  const row = (id: string) => ({
    messageId: id,
    uuid: id,
    kind: "user",
    text: id,
    fingerprint: id,
    textTruncated: false,
    pairUuid: null,
    toolName: null,
  });
  rpc.mockImplementation((method: string, input: { before?: number }) => {
    if (method === WS_METHODS.sessionEditorRead)
      return {
        revision: "r",
        copies: [],
        unparseableLines: 0,
        rows: input.before ? [row("first")] : [row("second"), row("last")],
        nextBefore: input.before ? null : 1,
      };
    if (method === WS_METHODS.sessionEditorGetPendingApply)
      return {
        turnRunning: true,
        pending: {
          armId: "arm",
          operations: [{ _tag: "edit", uuid: "first", text: "saved", expected: "first" }],
        },
      };
    if (method === WS_METHODS.sessionEditorDisarmApply) return { disarmed: true };
    throw new Error(method);
  });
  const unexpectedMessage = (): never => {
    throw new Error("The controller did not find the requested row.");
  };
  const ready = Promise.withResolvers<void>();
  const stop = registry.subscribe(editor.atom, (state) => {
    if (state?.pending && !state.busy) ready.resolve();
  });
  try {
    editor.open("second", unexpectedMessage);
    await ready.promise;
    const remounted = host.forThread(scope);
    remounted.open("last", unexpectedMessage);
    expect(registry.get(editor.atom)?.messageId).toBe("last");
    await remounted.cancel();
    const result = registry.get(editor.atom);
    expect(result?.pending).toBeNull();
    expect(result?.changes.current.edits.get("first")).toBe("saved");
    expect(result?.row?.messageId).toBe("last");
  } finally {
    stop();
    registry.dispose();
  }
});
