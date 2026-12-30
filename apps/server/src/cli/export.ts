import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as References from "effect/References";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import { authLocationFlags, resolveCliAuthConfig } from "./config.ts";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as GlobalFlag from "effect/cli/GlobalFlag";

const toJsonLine = (line: unknown): string => JSON.stringify(line);

class ExportTurnsError extends Schema.TaggedError<ExportTurnsError>()("ExportTurnsError", {
  detail: Schema.String,
}) {
  override readonly [Runtime.errorReported] = false;
  override get message(): string {
    return this.detail;
  }
}

const exportTurnsCommand = Command.make("turns", {
  ...authLocationFlags,
  since: Flag.Int("since").pipe(
    Flag.withDescription(
      "The cursor the previous run printed last (an export stamp, not a time); 0 reads every turn this machine still keeps.",
    ),
    Flag.withDefault(0),
  ),
  until: Flag.String("until").pipe(
    Flag.withDescription("Only turns that completed by this ISO time."),
    Flag.optional,
  ),
}).pipe(
  Command.withDescription(
    "Print every completed turn of every provider on this machine as JSON lines (thread, turn with token usage and durationMs, the user's message, tool calls with durationMs including those of subagent threads, final message), then the cursor for the next run. Reads the database read-only, whether or not the server runs.",
  ),
  Command.withHandler(
    Effect.fn("cli.export.turns")(
      function* (flags) {
        const config = yield* resolveCliAuthConfig(flags, yield* GlobalFlag.LogLevel, {
          quietLogs: true,
        });
        yield* Effect.gen(function* () {
          const { dbPath } = yield* ServerConfig.ServerConfig;
          const fs = yield* FileSystem.FileSystem;
          if (!(yield* fs.exists(dbPath))) {
            return yield* Console.log(toJsonLine({ kind: "cursor", next: flags.since }));
          }
          // The export reads through the orchestrator's projections, the CLI's largest module graph.
          const { exportTurns } = yield* Effect.promise(() => import("../export/TurnExport.ts"));
          yield* exportTurns({
            since: flags.since,
            until: Option.getOrUndefined(flags.until),
          }).pipe(
            Stream.runForEach((line) => Console.log(toJsonLine(line))),
            Effect.provide(NodeSqliteClient.layer({ filename: dbPath, readonly: true })),
          );
        }).pipe(
          Effect.provide(ServerConfig.layer(config)),
          Effect.provideService(References.MinimumLogLevel, "Error"),
        );
      },
      Effect.catch((error) => {
        const detail = `Could not export this machine's turns: ${String(error.message ?? error._tag).split("\n")[0]}`;
        return Console.error(detail).pipe(
          Effect.andThen(Effect.fail(new ExportTurnsError({ detail }))),
        );
      }),
    ),
  ),
);

export const exportCommand = Command.make("export").pipe(
  Command.withDescription("Export this machine's T3 Code data for other tools."),
  Command.withSubcommands([exportTurnsCommand]),
);
