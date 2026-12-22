import * as NodeOS from "node:os";

import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Config from "effect/Config";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

export class CodeguardReportError extends Schema.TaggedError<CodeguardReportError>()(
  "CodeguardReportError",
  { cause: Schema.Defect() },
) {}

const SpoolBody = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  start: Schema.String,
  kind: Schema.String,
  threadId: Schema.NullOr(Schema.String),
  evidence: Schema.NullOr(Schema.String),
  noticedBy: Schema.String,
  how: Schema.String,
  foundBy: Schema.String,
});
const encodeSpoolBody = Schema.encodeSync(Schema.fromJsonString(SpoolBody));

export type CodeguardReportKind = "drift" | "waste" | "duplication" | "other";

const folderFor = (kind: CodeguardReportKind): string => (kind === "other" ? "incidents" : "waste");

/** Codeguard's spool root; `T3_CODEGUARD_REPORTS_PATH` overrides (tests, other hosts). */
const spoolRoot = Effect.gen(function* () {
  const path = yield* Path.Path;
  const override = yield* Config.String("T3_CODEGUARD_REPORTS_PATH").pipe(Config.option);
  if (Option.isSome(override)) return override.value;
  const spool = yield* Config.String("BUG_REPORT_SPOOL").pipe(Config.option);
  if (Option.isSome(spool)) return spool.value;
  const stateHome = yield* Config.String("CODEGUARD_STATE_HOME").pipe(
    Config.orElse(() => Config.String("XDG_STATE_HOME")),
    Config.option,
  );
  const base = Option.isSome(stateHome)
    ? stateHome.value
    : path.join(NodeOS.homedir(), ".local", "state");
  return path.join(base, "codeguard");
});

export const fileCodeguardReport = Effect.fn("Agenda.fileCodeguardReport")(function* (input: {
  readonly kind: CodeguardReportKind;
  readonly threadId?: string | undefined;
  readonly summary: string;
  readonly evidence?: string | undefined;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const now = yield* Clock.currentTimeMillis;
  const at = DateTime.formatIso(DateTime.makeUnsafe(now));
  const id = `${now.toString(36)}-${Buffer.from(yield* random.randomBytes(4)).toString("hex")}`;
  const root = yield* spoolRoot;
  const dir = path.join(root, folderFor(input.kind));
  const target = path.join(dir, `${id}.json`);
  const text = encodeSpoolBody({
    id,
    title: input.summary,
    start: at,
    kind: input.kind,
    threadId: input.threadId ?? null,
    evidence: input.evidence ?? null,
    noticedBy: "agenda-assistant",
    how: input.evidence ?? input.summary,
    foundBy: "agenda-assistant",
  });
  yield* fileSystem.makeDirectory(dir, { recursive: true }).pipe(
    Effect.andThen(fileSystem.writeFileString(target, `${text}\n`)),
    Effect.mapError((cause) => new CodeguardReportError({ cause })),
  );
  return { path: target, at, id };
});
