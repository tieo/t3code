// oxlint-disable effecttsgo/node-builtin-import -- The sweep works on raw files and SQLite handles while no server runs.
import * as NodeFS from "node:fs";

import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as GlobalFlag from "effect/cli/GlobalFlag";
import * as Prompt from "effect/cli/Prompt";
import * as Redacted from "effect/Redacted";

import * as ServerConfig from "../config.ts";
import { redactHome, redactionRoots } from "../redact/redactHome.ts";
import { itemContent, MIN_SECRET_LENGTH, REDACTION_MARKER } from "../redact/redaction.ts";
import { projectLocationFlags, resolveCliAuthConfig } from "./config.ts";

class RedactError extends Schema.TaggedError<RedactError>()("RedactError", {
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

// Never an argument: arguments reach shell history and the process list. Piped input carries
// one value per line, so every known secret goes in a single pass over the stores.
const readSecrets = Effect.gen(function* () {
  if (!process.stdin.isTTY) {
    return [
      ...new Set(
        NodeFS.readFileSync(0, "utf8")
          .split(/\r?\n/)
          .filter((line) => line.length > 0),
      ),
    ];
  }
  return [Redacted.value(yield* Prompt.run(Prompt.Password({ message: "Value to redact" })))];
});

export const redactCommand = Command.make("redact", {
  ...projectLocationFlags,
  item: Flag.String("item").pipe(
    Flag.withDescription("Redact the content of this message or turn item instead of a value."),
    Flag.optional,
  ),
  also: Flag.String("also").pipe(
    Flag.withDescription("Another folder or file to redact, such as a backup. Repeatable."),
    Flag.atLeast(0),
  ),
}).pipe(
  Command.withDescription(
    "Remove secrets from the event log, projections, search, attachments, logs and provider transcripts. Stop the server and every agent CLI first. Reads values from a hidden prompt or from standard input, one per line.",
  ),
  Command.withHandler(
    Effect.fn("cli.redact")(function* (flags) {
      const logLevel = yield* GlobalFlag.LogLevel;
      const config = yield* resolveCliAuthConfig(flags, logLevel, {
        quietLogs: true,
        prepareDirectories: false,
      });
      yield* Effect.gen(function* () {
        const paths = yield* ServerConfig.ServerConfig;
        if (!NodeFS.existsSync(paths.dbPath)) {
          return yield* new RedactError({ detail: `No database at ${paths.dbPath}.` });
        }
        const values: ReadonlyArray<string> = Option.isSome(flags.item)
          ? itemContent(paths.dbPath, flags.item.value)
          : yield* readSecrets;
        if (values.length === 0 || values.some((value) => value.length < MIN_SECRET_LENGTH)) {
          return yield* new RedactError({
            detail: Option.isSome(flags.item)
              ? "No message or turn item with that id has content to redact."
              : values.length === 0
                ? "No value was given."
                : `Every value needs at least ${MIN_SECRET_LENGTH} characters.`,
          });
        }
        const scope = yield* redactionRoots({ baseDir: paths.baseDir, paths, also: flags.also });
        const report = yield* redactHome({ paths, ...scope, values });
        for (const [path, changed] of report.databases) {
          if (changed > 0) yield* Console.log(`${changed} values rewritten in ${path}`);
        }
        for (const path of report.files) yield* Console.log(`rewritten ${path}`);
        if (report.remaining.length > 0) {
          for (const path of report.remaining) yield* Console.error(`NOT CLEAN ${path}`);
          return yield* new RedactError({ detail: "Some copies remain, listed above." });
        }
        yield* Console.log(
          Option.isSome(flags.item)
            ? `Done. That content now reads ${REDACTION_MARKER}. A secret quoted from it elsewhere needs a second run with the value itself.`
            : `Done. No copy found in the searched files; matches now read ${REDACTION_MARKER}.`,
        );
        yield* Console.log(
          "Not searched: git checkpoints in your repositories, sign-in files, linked servers (run this there too), connected devices and backups (--also). Rotate the secret.",
        );
      }).pipe(
        Effect.provide(ServerConfig.layer(config)),
        Effect.provideService(References.MinimumLogLevel, "Error"),
      );
    }),
  ),
);
