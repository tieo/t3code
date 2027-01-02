import * as Config from "effect/Config";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

/** Absolute path to a JSON file saying how each model did, written by a tool outside T3. */
const RECORDS_ENV = "T3CODE_MODEL_RECORDS";
const MAX_FILE_BYTES = 256 * 1024;
const MAX_LINE_LENGTH = 400;

const RecordFile = Schema.fromJsonString(
  Schema.Struct({
    at: Schema.DateTimeUtcFromString,
    note: Schema.String,
    models: Schema.Record(Schema.String, Schema.String),
  }),
);
const decodeRecordFile = Schema.decodeUnknownEffect(RecordFile);

export interface ModelRecords {
  readonly note: string;
  readonly lineFor: (slug: string) => string | undefined;
}

function lineFor(models: Readonly<Record<string, string>>, slug: string): string | undefined {
  // Some Antigravity slugs carry the effort, and OpenRouter slugs a vendor prefix.
  const key = [
    slug,
    slug.replace(/-(?:low|medium|high|xhigh)$/, ""),
    slug.slice(slug.lastIndexOf("/") + 1),
  ].find((candidate) => Object.hasOwn(models, candidate));
  return key === undefined ? undefined : models[key]?.slice(0, MAX_LINE_LENGTH);
}

/** Returns a reader of the records file. It never fails: a file it cannot use means no records. */
export const makeModelRecordsReader = Effect.gen(function* () {
  const path = Option.getOrUndefined(
    yield* Config.String(RECORDS_ENV).pipe(Config.option, Effect.orDie),
  );
  const fileSystem = yield* FileSystem.FileSystem;
  const warned = yield* Ref.make(false);
  const unusable = Effect.fnUntraced(function* (reason: string) {
    if (yield* Ref.getAndSet(warned, true)) return undefined;
    yield* Effect.logWarning("model records not shown", { path, reason });
    return undefined;
  });

  const load = Effect.fnUntraced(
    function* (file: string) {
      // A pipe or device would block the read.
      if ((yield* fileSystem.stat(file)).type !== "File") return yield* unusable("not a file");
      const chunks = yield* Stream.runCollect(
        fileSystem.stream(file, { bytesToRead: MAX_FILE_BYTES + 1 }),
      );
      const bytes = Buffer.concat(Array.from(chunks));
      if (bytes.length > MAX_FILE_BYTES) return yield* unusable("larger than 256 KiB");
      const { at, note, models } = yield* decodeRecordFile(bytes.toString("utf8"));
      return {
        note: `${note.slice(0, MAX_LINE_LENGTH)} (${DateTime.formatIso(at).slice(0, 10)})`,
        lineFor: (slug: string) => lineFor(models, slug),
      } satisfies ModelRecords;
    },
    Effect.catchTags({
      PlatformError: (error) =>
        error.reason._tag === "NotFound" ? Effect.undefined : unusable(error.reason._tag),
      SchemaError: () => unusable("not JSON of the expected shape"),
    }),
  );

  return path === undefined ? Effect.undefined : Effect.suspend(() => load(path));
});
