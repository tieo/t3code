import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as Journal from "./CardReviewJournal.ts";

it.effect(
  "recovers undelivered observations after reopening and deduplicates acknowledged cards",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped();
      const database = path.join(directory, "state.sqlite");
      const journal = () =>
        Journal.layer.pipe(Layer.provide(SqlitePersistence.layerFromPath(database)), Layer.fresh);
      const question = {
        cardKey: "card:question",
        environmentId: EnvironmentId.make("test"),
        threadId: ThreadId.make("thread:review"),
        sourceId: "request:question",
        kind: "question" as const,
        surface: "mobile" as const,
      };
      const result = {
        ...question,
        cardKey: "card:result",
        sourceId: "run:result",
        kind: "result" as const,
      };

      yield* Effect.gen(function* () {
        const store = yield* Journal.CardReviewJournal;
        yield* store.record(question);
        yield* store.record(question);
        yield* store.record(result);
      }).pipe(Effect.provide(journal()));

      const acknowledged = yield* Effect.gen(function* () {
        const store = yield* Journal.CardReviewJournal;
        const pending = yield* store.claim();
        expect(pending.map(({ cardKey }) => cardKey)).toEqual([question.cardKey, result.cardKey]);
        const first = pending[0];
        if (!first) return yield* Effect.die("Missing question observation");
        yield* store.record({ ...result, cardKey: "card:late-result", sourceId: "run:late" });
        expect((yield* store.claim()).map(({ cardKey }) => cardKey)).toEqual([
          question.cardKey,
          result.cardKey,
        ]);
        yield* store.acknowledge(first.sequence);
        return first.sequence;
      }).pipe(Effect.provide(journal()));

      yield* Effect.gen(function* () {
        const store = yield* Journal.CardReviewJournal;
        yield* store.record(question);
        yield* store.acknowledge(acknowledged);
        expect((yield* store.claim()).map(({ cardKey }) => cardKey)).toEqual(["card:late-result"]);
      }).pipe(Effect.provide(journal()));
    }).pipe(Effect.provide(NodeServices.layer)),
);
