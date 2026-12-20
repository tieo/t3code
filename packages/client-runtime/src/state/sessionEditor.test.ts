import { EnvironmentId, ThreadId, WS_METHODS } from "@t3tools/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";
import * as Layer from "effect/Layer";
import * as Effect from "effect/Effect";
import { it, expect, vi } from "vite-plus/test";
import { EnvironmentRegistry } from "../connection/registry.ts";
import { mSource } from "gt-i18n";
import { createNativeSessionEditor, sessionEditorControls } from "./sessionEditor.ts";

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

it("can cancel a native lookup, retry a missing row and edit the full message from the pencil", async () => {
  const registry = AtomRegistry.make();
  const host = createNativeSessionEditor(
    Atom.runtime(Layer.effect(EnvironmentRegistry, Effect.die("Unexpected host connection"))),
    registry,
  );
  const editor = host.forThread({
    threadId: ThreadId.make("thread"),
    environmentId: EnvironmentId.make("host"),
  });
  let ready = Promise.withResolvers<void>();
  const missing = Promise.withResolvers<void>();
  const stop = registry.subscribe(editor.atom, (state) => {
    if (state?.error) missing.resolve();
    if (state?.field && !state.busy) ready.resolve();
  });
  const view = () =>
    sessionEditorControls(editor, registry.get(editor.atom)!, mSource, true, vi.fn());
  let found = false;
  rpc.mockImplementation((method: string, input: { before?: number }) => {
    if (method === WS_METHODS.sessionEditorRead)
      return {
        revision: "r",
        copies: [],
        nextBefore: found && !input.before ? 1 : null,
        rows:
          found && !input.before
            ? [
                {
                  uuid: "event",
                  itemId: "item",
                  kind: "tool_call",
                  text: "Stopped",
                  portable: true,
                  editable: false,
                  textTruncated: false,
                  fingerprint: "event",
                },
                { uuid: "native", kind: "tool_result", text: "result", textTruncated: false },
              ]
            : found
              ? [
                  {
                    messageId: "id",
                    uuid: "row",
                    itemId: "anchor",
                    text: "preview",
                    kind: "assistant",
                    textTruncated: true,
                    fingerprint: "original",
                  },
                ]
              : [],
      };
    if (method === WS_METHODS.sessionEditorGetPendingApply)
      return { turnRunning: true, pending: null };
    if (method === WS_METHODS.sessionEditorArmApply)
      return { armId: "arm", fired: false, refusedReason: null };
    if (method === WS_METHODS.sessionEditorDisarmApply) return { disarmed: true };
    if (method === WS_METHODS.sessionEditorReadEntry) return { text: "full".repeat(900) };
    throw new Error(method);
  });
  try {
    editor.open("id", mSource);
    expect(view().actions.map((a) => a.label)).toEqual(["Cancel"]);
    view().actions[0]!.onPress();
    expect(registry.get(editor.atom)).toBeNull();
    editor.open("id", mSource, "rewind");
    await missing.promise;
    const staged = Promise.withResolvers<void>();
    const unwatch = registry.subscribe(editor.atom, (state) => {
      if (state?.changes.current.deletes.size) staged.resolve();
    });
    found = true;
    view()
      .actions.find((a) => a.label === "Retry")!
      .onPress();
    await staged.promise;
    unwatch();
    expect([...registry.get(editor.atom)!.changes.current.deletes]).toEqual(["event"]);
    expect(view().input).toBeNull();
    expect(rpc.mock.calls.map(([method]) => method)).not.toContain(
      WS_METHODS.sessionEditorArmApply,
    );
    editor.change({ type: "undo" });
    editor.open("id", mSource);
    await ready.promise;
    expect(view().input?.value).toBe("full".repeat(900));
    expect(view().menu.map((action) => action.id)).toContain("insert-agent");
    view()
      .menu.find((action) => action.id === "rewind")!
      .onPress();
    expect([...registry.get(editor.atom)!.changes.current.deletes]).toEqual(["event"]);
    expect(registry.get(editor.atom)?.targets.get("event")?.itemId).toBe("item");
    editor.change({ type: "undo" });
    ready = Promise.withResolvers<void>();
    editor.edit(registry.get(editor.atom)!.row!);
    await ready.promise;
    view().input!.onChange("revised");
    expect(view().menu).toHaveLength(0);
    const saving = editor.save();
    editor.save();
    await saving;
    expect(
      rpc.mock.calls.filter(([method]) => method === WS_METHODS.sessionEditorArmApply),
    ).toEqual([
      [
        WS_METHODS.sessionEditorArmApply,
        {
          threadId: "thread",
          revision: "r",
          expectedArmId: null,
          mode: "after_turn",
          operations: [{ _tag: "edit", uuid: "row", text: "revised", expected: "original" }],
        },
      ],
    ]);
    await editor.cancel();
    expect(registry.get(editor.atom)?.changes.current.edits.get("row")).toBe("revised");
    expect(view().actions.map((a) => a.label)).toContain("After this turn");
    view()
      .menu.find((action) => action.id === "insert-agent")!
      .onPress();
    view().input!.onChange("first draft");
    editor.save();
    view()
      .actions.find((action) => action.label === "Changes (2)")!
      .onPress();
    view()
      .actions.find((action) => action.label.includes("first draft"))!
      .onPress();
    view().input!.onChange("final draft");
    editor.save();
    expect(registry.get(editor.atom)?.changes.current.inserts).toMatchObject([
      { afterUuid: "row", role: "assistant", text: "final draft" },
    ]);
    editor.change({ type: "undo" });
    expect(registry.get(editor.atom)?.changes.current.inserts[0]?.text).toBe("first draft");
  } finally {
    stop();
    registry.dispose();
  }
});
