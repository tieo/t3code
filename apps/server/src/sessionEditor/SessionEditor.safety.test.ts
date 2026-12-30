// oxlint-disable effecttsgo/node-builtin-import -- Builds transcript files in a temp directory and reads them back to compare bytes.
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import pendingFiles from "../persistence/Migrations/142_SessionEditorPendingFiles.ts";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Layer from "effect/Layer";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { ErrorReporting, disabled } from "../observability/ErrorReporting.ts";
import * as ServerConfig from "../config.ts";
import { BUILT_IN_DRIVERS } from "../provider/builtInDrivers.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import { codexRollout } from "./fixtures/codexRollout.ts";
import * as SessionEditor from "./SessionEditor.ts";
import { SessionEditorRecord, planTranscriptRecord } from "./TranscriptRecord.ts";
import { registerLiveWorkProbe } from "./transcriptEditedSignal.ts";
import { readSnapshot, writeSnapshot } from "./TimelineHistory.ts";
import { ThreadId } from "@t3tools/contracts/baseSchemas";

const threadId = ThreadId.make("thread_safety");

// The R24 timeline record of each apply that reached the file.
const recorded: Array<unknown> = [];

const setup = async (driver: "codex" | "claudeAgent") => {
  const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "editor-service-"));
  const dir =
    driver === "codex"
      ? NodePath.join(home, ".codex", "sessions", "2026", "12", "10")
      : NodePath.join(home, ".claude", "projects", "p");
  await NodeFSP.mkdir(dir, { recursive: true });
  const path = NodePath.join(
    dir,
    driver === "codex" ? "rollout-2026-12-10T10-00-00-native1.jsonl" : "native1.jsonl",
  );
  await NodeFSP.writeFile(
    path,
    driver === "codex"
      ? codexRollout
      : `{"parentUuid":null,"type":"user","uuid":"u1","message":{"role":"user","content":"hi"}}\n`,
  );
  return { home, path };
};

const editorLayer = (
  home: string,
  detached: Array<string>,
  detachFails: boolean,
  driver: string,
  withoutFile = false,
  timeline = { sequence: 1, text: "hello" },
) => {
  const at = DateTime.makeUnsafe("2026-12-10T10:00:00Z");
  const source = {
    threadId,
    runId: null,
    nodeId: null,
    createdBy: "user",
    creationSource: "server",
    attachments: [],
    updatedAt: at,
  };
  const state = {
    runs: [],
    thread: { id: threadId, activeProviderThreadId: "pt1" },
    messages: withoutFile
      ? [{ ...source, id: "m1", role: "user", text: "hello", createdAt: at, streaming: false }]
      : [],
    turnItems: withoutFile
      ? [
          {
            ...source,
            id: "item1",
            inputIntent: "turn_start",
            status: "completed",
            title: null,
            providerThreadId: "pt1",
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            startedAt: at,
            completedAt: at,
            type: "user_message",
            threadId,
            messageId: "m1",
            ordinal: 1,
            text: "hello",
          },
        ]
      : [],
    providerThreads: [
      {
        appThreadId: threadId,
        id: "pt1",
        driver,
        providerSessionId: "ps1",
        nativeThreadRef: withoutFile ? null : { nativeId: "native1" },
      },
    ],
  };
  const projection = {
    getThreadRecords: () =>
      Effect.succeed({
        ...state,
        turnItems: state.turnItems.map((entry) => ({ ...entry, text: timeline.text })),
        messages: state.messages.map((message) => ({ ...message, text: timeline.text })),
      }),
    getTurnItem: ({ itemId }: { itemId: string }) =>
      Effect.succeed(state.turnItems.find((item) => item.id === itemId) ?? null),
  };
  const sessions = {
    detach: (input: { providerSessionId: string }) =>
      detachFails
        ? Effect.fail({ message: "no way to stop it" })
        : Effect.sync(() => void detached.push(input.providerSessionId)),
  };
  return SessionEditor.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.effectDiscard(pendingFiles.pipe(Effect.orDie)).pipe(
          Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
          Layer.orDie,
        ),
        Layer.succeed(ProjectionStore.ProjectionStoreV2, projection as never),
        Layer.succeed(EventSink.EventSinkV2, {
          latestSequence: () => Effect.succeed(timeline.sequence),
        } as never),
        Layer.succeed(ProviderSessionManager.ProviderSessionManagerV2, sessions as never),
        Layer.succeed(HostProcess.HomeDirectory, home),
        ThreadCommandExecutor.layer,
        Layer.succeed(ServerConfig.ServerConfig, { stateDir: home } as never),
        Layer.succeed(
          SessionEditorRecord,
          SessionEditorRecord.of({
            prepare: (projection, operations, originals) =>
              Effect.succeed(
                planTranscriptRecord({
                  messages: projection.messages,
                  items: projection.turnItems,
                  operations,
                  originals,
                  now: "2026-12-10T10:10:00.000Z",
                  newMessageId: () => {
                    throw new Error("Unexpected insert");
                  },
                }),
              ),
            record: (input) =>
              Effect.sync(() => {
                if (withoutFile && input.plan.messages[0]) {
                  timeline.text = input.plan.messages[0].text;
                  timeline.sequence++;
                }
                recorded.push(input);
                return {} as never;
              }),
          }),
        ),
      ),
    ),
  );
};

const applyOnce = (
  home: string,
  _path: string,
  detached: Array<string>,
  detachFails: boolean,
  driver: "codex" | "claudeAgent",
  uuid: string,
) =>
  Effect.gen(function* () {
    recorded.length = 0;
    const editor = yield* SessionEditor.SessionEditor;
    const { revision } = yield* editor.read({ threadId });
    return yield* editor.apply({
      threadId,
      revision,
      operations: [{ _tag: "edit", uuid, text: "changed" }],
    });
  }).pipe(Effect.provide(editorLayer(home, detached, detachFails, driver)));

it.effect("a Codex apply ends the thread's live provider session before the rewrite", () =>
  Effect.gen(function* () {
    const { home, path } = yield* Effect.promise(() => setup("codex"));
    const detached: Array<string> = [];
    yield* applyOnce(home, path, detached, false, "codex", "l2");
    expect(detached).toEqual(["ps1"]);
    expect(yield* Effect.promise(() => NodeFSP.readFile(path, "utf8"))).toContain("changed");
    expect(recorded).toHaveLength(1);
  }),
);

it.effect("a Codex apply is refused, file untouched, when the live session cannot be ended", () =>
  Effect.gen(function* () {
    const { home, path } = yield* Effect.promise(() => setup("codex"));
    const before = yield* Effect.promise(() => NodeFSP.readFile(path));
    const reports: unknown[] = [];
    const error = yield* applyOnce(home, path, [], true, "codex", "l2").pipe(
      Effect.flip,
      Effect.provideService(ErrorReporting, {
        ...disabled,
        enabled: true,
        report: (event) => reports.push(event),
      }),
    );
    expect(reports).toEqual([
      {
        kind: "session-editor",
        level: "error",
        message: "Session editor save failed",
        state: true,
        tags: { action: "save", reason: "failed" },
        fingerprint: ["session-editor", "save", "failed"],
      },
    ]);
    expect(error.reason).toBe("failed");
    expect(recorded).toHaveLength(0);
    expect(Buffer.compare(yield* Effect.promise(() => NodeFSP.readFile(path)), before)).toBe(0);
  }),
);

it.effect("a Claude apply is refused while the agent has background work", () =>
  Effect.gen(function* () {
    const { home, path } = yield* Effect.promise(() => setup("claudeAgent"));
    const before = yield* Effect.promise(() => NodeFSP.readFile(path));
    const unregister = registerLiveWorkProbe((nativeId) => Effect.succeed(nativeId === "native1"));
    const error = yield* applyOnce(home, path, [], false, "claudeAgent", "u1").pipe(
      Effect.flip,
      Effect.ensuring(Effect.sync(unregister)),
    );
    expect(error.reason).toBe("running");
    expect(error.detail).toContain("background work");
    expect(recorded).toHaveLength(0);
    expect(Buffer.compare(yield* Effect.promise(() => NodeFSP.readFile(path)), before)).toBe(0);
  }),
);

it.effect.each(BUILT_IN_DRIVERS.map((driver) => driver.driverKind))(
  "%s without a local file can apply, reopen and restore through the portable editor",
  (driver) =>
    Effect.gen(function* () {
      const home = yield* Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "editor-portable-")),
      );
      yield* Effect.gen(function* () {
        const editor = yield* SessionEditor.SessionEditor;
        const page = yield* editor.read({ threadId });
        expect(page.rows[0]?.uuid).toBe("item1");
        expect((yield* editor.status(threadId)).route).toBe("fallback");
        expect((yield* editor.readEntry({ threadId, uuid: "item1" })).text).toBe("hello");
        const result = yield* editor.apply({
          threadId,
          revision: page.revision,
          operations: [
            { _tag: "edit", uuid: "item1", text: "changed", expected: page.rows[0]!.fingerprint! },
          ],
        });
        const updated = yield* editor.read({ threadId });
        expect(updated.rows[0]?.text).toBe("changed");
        expect(updated.copies[0]?.id).toBe(result.copy.id);
        yield* editor.putBack({ threadId, revision: updated.revision, copyId: result.copy.id });
        expect((yield* editor.read({ threadId })).rows[0]?.text).toBe("hello");
      }).pipe(
        Effect.provide(editorLayer(home, [], false, driver, true)),
        Effect.ensuring(Effect.promise(() => NodeFSP.rm(home, { recursive: true, force: true }))),
      );
    }),
);

it.effect("a new projection sequence invalidates an unchanged providerless preview", () => {
  const timeline = { sequence: 1, text: "first" };
  return Effect.gen(function* () {
    const editor = yield* SessionEditor.SessionEditor;
    const original = yield* editor.read({ threadId });
    expect(original.rows[0]?.text).toBe("first");
    timeline.sequence++;
    timeline.text = "second";
    const changed = yield* editor.read({ threadId });
    expect(changed.rows[0]?.text).toBe("second");
    expect(changed.revision).not.toBe(original.revision);
  }).pipe(Effect.provide(editorLayer(NodeOS.tmpdir(), [], false, "codex", true, timeline)));
});

it.effect("an armed edit cannot follow a line id onto different content at turn end", () =>
  Effect.gen(function* () {
    const { home, path } = yield* Effect.promise(() => setup("claudeAgent"));
    yield* Effect.gen(function* () {
      const editor = yield* SessionEditor.SessionEditor;
      const before = yield* editor.read({ threadId });
      const text = yield* Effect.promise(() => NodeFSP.readFile(path, "utf8"));
      yield* Effect.promise(() => NodeFSP.writeFile(path, text.replace('"hi"', '"replacement"')));
      const later = yield* editor.read({ threadId });
      const result = yield* editor
        .apply({
          threadId,
          revision: later.revision,
          operations: [
            { _tag: "edit", uuid: "u1", text: "changed", expected: before.rows[0]!.fingerprint! },
          ],
        })
        .pipe(Effect.result);
      expect(result._tag).toBe("Failure");
      expect(yield* Effect.promise(() => NodeFSP.readFile(path, "utf8"))).toContain("replacement");
    }).pipe(Effect.provide(editorLayer(home, [], false, "claudeAgent")));
  }),
);

it.effect("an entry appended after the read does not refuse changes verified per entry", () =>
  Effect.gen(function* () {
    const { home, path } = yield* Effect.promise(() => setup("claudeAgent"));
    yield* Effect.gen(function* () {
      const editor = yield* SessionEditor.SessionEditor;
      const before = yield* editor.read({ threadId });
      yield* Effect.promise(() =>
        NodeFSP.appendFile(
          path,
          `{"parentUuid":"u1","type":"user","uuid":"u2","message":{"role":"user","content":"retry notice"}}\n`,
        ),
      );
      const unguarded = yield* editor
        .apply({
          threadId,
          revision: before.revision,
          operations: [{ _tag: "edit", uuid: "u1", text: "changed" }],
        })
        .pipe(Effect.flip);
      expect(unguarded.reason).toBe("conflict");
      yield* editor.apply({
        threadId,
        revision: before.revision,
        operations: [
          { _tag: "edit", uuid: "u1", text: "changed", expected: before.rows[0]!.fingerprint! },
        ],
      });
      const written = yield* Effect.promise(() => NodeFSP.readFile(path, "utf8"));
      expect(written).toContain('"changed"');
      expect(written).toContain("retry notice");

      const read = yield* editor.read({ threadId });
      const notice = read.rows.find((row) => row.uuid === "u2")!;
      yield* Effect.promise(() =>
        NodeFSP.appendFile(
          path,
          `{"parentUuid":"u2","type":"user","uuid":"u3","message":{"role":"user","content":"second notice"}}\n`,
        ),
      );
      yield* editor.apply({
        threadId,
        revision: read.revision,
        operations: [{ _tag: "delete", uuid: "u2", expected: notice.fingerprint!, andLater: true }],
      });
      const cut = yield* Effect.promise(() => NodeFSP.readFile(path, "utf8"));
      expect(cut).toContain('"changed"');
      expect(cut).not.toContain("retry notice");
      expect(cut).not.toContain("second notice");
    }).pipe(
      Effect.provide(editorLayer(home, [], false, "claudeAgent")),
      Effect.ensuring(Effect.promise(() => NodeFSP.rm(home, { recursive: true, force: true }))),
    );
  }),
);

it("preserves Unicode line separators in snapshots and rejects missing records", async () => {
  const folder = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "editor-copy-"));
  try {
    const file = NodePath.join(folder, "copy");
    const empty = { lineage: "a\u2028\u2029b", messages: [], items: [] };
    await writeSnapshot(folder, "copy", empty);
    expect(await readSnapshot(file)).toEqual(empty);
    await NodeFSP.writeFile(file, JSON.stringify({ lineage: "a", messages: 1, items: 0 }) + "\n");
    await expect(readSnapshot(file)).rejects.toThrow();
  } finally {
    await NodeFSP.rm(folder, { recursive: true, force: true });
  }
});

it.effect("a provider copy from before paired snapshots can still be restored and undone", () =>
  Effect.gen(function* () {
    const { home, path } = yield* Effect.promise(() => setup("claudeAgent"));
    yield* Effect.gen(function* () {
      const editor = yield* SessionEditor.SessionEditor;
      const copyId = NodePath.basename(path) + ".2026-12-10T10-00-00-000Z.editor-copy";
      const file = NodePath.join(NodePath.dirname(path), copyId);
      const original = yield* Effect.promise(() => NodeFSP.readFile(path, "utf8"));
      const prior = original.replace('"hi"', '"before"');
      yield* Effect.promise(() => NodeFSP.writeFile(file, prior));
      const first = yield* editor.read({ threadId });
      yield* editor.putBack({ threadId, copyId, revision: first.revision });
      expect(yield* Effect.promise(() => NodeFSP.readFile(path, "utf8"))).toBe(prior);
      const second = yield* editor.read({ threadId });
      const undo = second.copies.find((copy) => copy.id !== copyId)!;
      yield* editor.putBack({ threadId, copyId: undo.id, revision: second.revision });
      expect(yield* Effect.promise(() => NodeFSP.readFile(path, "utf8"))).toBe(original);
    }).pipe(
      Effect.provide(editorLayer(home, [], false, "claudeAgent")),
      Effect.ensuring(Effect.promise(() => NodeFSP.rm(home, { recursive: true, force: true }))),
    );
  }),
);

it.effect(
  "Put back right after an own Apply ignores metadata Claude appends, not new entries",
  () =>
    Effect.gen(function* () {
      const { home, path } = yield* Effect.promise(() => setup("claudeAgent"));
      yield* Effect.gen(function* () {
        const editor = yield* SessionEditor.SessionEditor;
        const before = yield* editor.read({ threadId });
        const applied = yield* editor.apply({
          threadId,
          revision: before.revision,
          operations: [{ _tag: "edit", uuid: "u1", text: "changed" }],
        });
        const after = yield* editor.read({ threadId });
        expect(after.revision).toBe(applied.revision);
        // An idle Claude process re-appends its session metadata after the file was replaced.
        yield* Effect.promise(() =>
          NodeFSP.appendFile(
            path,
            `{"type":"last-prompt","lastPrompt":"hi","sessionId":"native1"}\n{"type":"cost-state","sessionId":"native1"}\n`,
          ),
        );
        yield* editor.putBack({ threadId, revision: after.revision, copyId: applied.copy.id });
        expect(yield* Effect.promise(() => NodeFSP.readFile(path, "utf8"))).toContain('"hi"');

        const restored = yield* editor.read({ threadId });
        yield* Effect.promise(() =>
          NodeFSP.appendFile(
            path,
            `{"parentUuid":"u1","type":"user","uuid":"u2","message":{"role":"user","content":"new"}}\n`,
          ),
        );
        const undo = restored.copies.find((copy) => copy.id !== applied.copy.id)!;
        const refused = yield* editor
          .putBack({ threadId, revision: restored.revision, copyId: undo.id })
          .pipe(Effect.flip);
        expect(refused.reason).toBe("conflict");
      }).pipe(
        Effect.provide(editorLayer(home, [], false, "claudeAgent")),
        Effect.ensuring(Effect.promise(() => NodeFSP.rm(home, { recursive: true, force: true }))),
      );
    }),
);

it.effect("History names what each Apply and Put back changed", () =>
  Effect.gen(function* () {
    const home = yield* Effect.promise(() =>
      NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "editor-history-")),
    );
    yield* Effect.gen(function* () {
      const editor = yield* SessionEditor.SessionEditor;
      const page = yield* editor.read({ threadId });
      const applied = yield* editor.apply({
        threadId,
        revision: page.revision,
        operations: [{ _tag: "edit", uuid: "item1", text: "changed" }],
      });
      const after = yield* editor.read({ threadId });
      expect(after.copies.find((copy) => copy.id === applied.copy.id)?.changes).toEqual([
        {
          _tag: "edited",
          place: { role: "user", number: 1 },
          before: "hello",
          after: "changed",
        },
      ]);
      const putBackTo = after.copies.find((copy) => copy.id === applied.copy.id)!.createdAt;
      yield* editor.putBack({ threadId, revision: after.revision, copyId: applied.copy.id });
      const restored = yield* editor.read({ threadId });
      expect(restored.copies.find((copy) => copy.id !== applied.copy.id)?.changes).toEqual([
        { _tag: "putBack", to: putBackTo },
      ]);
    }).pipe(
      Effect.provide(editorLayer(home, [], false, "codex", true)),
      Effect.ensuring(Effect.promise(() => NodeFSP.rm(home, { recursive: true, force: true }))),
    );
  }),
);
