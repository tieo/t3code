import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { findMessageInHistoryTail } from "./historyTail.ts";

const sentAtMs = Date.parse("2026-12-09T10:00:00.000Z");
const line = (timestamp: string, id: string, padding = "") =>
  JSON.stringify({ timestamp, id, padding });
// Lines longer than the read chunk make every message straddle a chunk boundary.
const padding = "x".repeat(700 * 1024);

const historyFile = (lines: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* fileSystem.makeTempFileScoped({ suffix: ".jsonl" });
    yield* fileSystem.writeFileString(path, `${lines.join("\n")}\n`);
    return path;
  });

const find = (path: string, id: string, maxBytes?: number) =>
  findMessageInHistoryTail({
    path,
    sentAtMs,
    matches: (candidate) => candidate.includes(`"id":"${id}"`),
    ...(maxBytes === undefined ? {} : { maxBytes }),
  });

describe("findMessageInHistoryTail", () => {
  it.effect("finds a message written after its send, across chunk boundaries", () =>
    Effect.gen(function* () {
      const path = yield* historyFile([
        line("2026-12-09T09:00:00.000Z", "old", padding),
        line("2026-12-09T10:00:01.000Z", "steer", padding),
        line("2026-12-09T10:00:02.000Z", "reply", padding),
        line("2026-12-09T10:00:03.000Z", "reply", padding),
      ]);
      assert.equal(yield* find(path, "steer"), "delivered");
      // The file's first line has no newline before it.
      assert.equal(yield* find(path, "old"), "delivered");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("finds a message on a line spanning several chunks", () =>
    Effect.gen(function* () {
      // Attachments inline base64, so one line can outgrow many chunks.
      const path = yield* historyFile([
        line("2026-12-09T09:00:00.000Z", "old"),
        line("2026-12-09T10:00:01.000Z", "steer", "x".repeat(3_500 * 1024)),
        line("2026-12-09T10:00:02.000Z", "reply"),
      ]);
      assert.equal(yield* find(path, "steer"), "delivered");
      assert.equal(yield* find(path, "lost"), "notDelivered");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("stops at a line older than the send and answers notDelivered", () =>
    Effect.gen(function* () {
      const path = yield* historyFile([
        line("2026-12-09T08:00:00.000Z", "steer"),
        line("2026-12-09T09:00:00.000Z", "old", padding),
        line("2026-12-09T10:00:02.000Z", "reply", padding),
      ]);
      // Lines from before the send are never read.
      assert.equal(yield* find(path, "steer"), "notDelivered");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("ends the search only at lines stamped when they were written", () =>
    Effect.gen(function* () {
      const path = yield* historyFile([
        line("2026-12-09T08:00:00.000Z", "prompt"),
        line("2026-12-09T10:00:01.000Z", "steer"),
        line("2026-12-09T09:00:00.000Z", "copied-stamp"),
        line("2026-12-09T10:00:02.000Z", "reply"),
      ]);
      const search = (id: string) =>
        findMessageInHistoryTail({
          path,
          sentAtMs,
          matches: (candidate) => candidate.includes(`"id":"${id}"`),
          stampedWhenWritten: (candidate) => !candidate.includes("copied-stamp"),
        });
      assert.equal(yield* search("steer"), "delivered");
      assert.equal(yield* search("lost"), "notDelivered");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("answers unknown when the budget runs out before the send", () =>
    Effect.gen(function* () {
      const path = yield* historyFile([
        line("2026-12-09T10:00:01.000Z", "steer", padding),
        line("2026-12-09T10:00:02.000Z", "reply", padding),
        line("2026-12-09T10:00:03.000Z", "reply", padding),
        line("2026-12-09T10:00:04.000Z", "reply", padding),
      ]);
      assert.equal(yield* find(path, "steer", 1024 * 1024), "unknown");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
