// @effect-diagnostics nodeBuiltinImport:off - Builds transcript files in a temp directory and reads them back to compare bytes.
import { expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import { codexRollout } from "./fixtures/codexRollout.ts";
import * as SessionEditor from "./SessionEditor.ts";
import { SessionEditorRecord } from "./TranscriptRecord.ts";
import { registerLiveWorkProbe } from "./transcriptEditedSignal.ts";
import { revisionOf } from "./transcriptEdit.ts";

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
) => {
  const projection = {
    getThreadProjection: () =>
      Effect.succeed({
        runs: [],
        providerThreads: [
          {
            appThreadId: threadId,
            driver,
            providerSessionId: "ps1",
            nativeThreadRef: { nativeId: "native1" },
          },
        ],
      }),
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
        Layer.succeed(ProjectionStore.ProjectionStoreV2, projection as never),
        Layer.succeed(ProviderSessionManager.ProviderSessionManagerV2, sessions as never),
        Layer.succeed(HostProcess.HomeDirectory, home),
        Layer.succeed(
          SessionEditorRecord,
          SessionEditorRecord.of({
            record: (input) =>
              Effect.sync(() => {
                recorded.push(input);
                return null;
              }),
          }),
        ),
      ),
    ),
  );
};

const applyOnce = (
  home: string,
  path: string,
  detached: Array<string>,
  detachFails: boolean,
  driver: "codex" | "claudeAgent",
  uuid: string,
) =>
  Effect.gen(function* () {
    recorded.length = 0;
    const editor = yield* SessionEditor.SessionEditor;
    const stat = yield* Effect.promise(() => NodeFSP.stat(path));
    return yield* editor.apply({
      threadId,
      revision: revisionOf(stat),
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
    const error = yield* applyOnce(home, path, [], true, "codex", "l2").pipe(Effect.flip);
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
