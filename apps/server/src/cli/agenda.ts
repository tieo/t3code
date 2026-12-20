import { AgendaAssistantPack, RunId, ThreadId } from "@t3tools/contracts";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as References from "effect/References";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import { Command, Flag, GlobalFlag } from "effect/cli";

import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as SqlClient from "effect/sql/SqlClient";
import { readAgendaCompletionEvidence } from "../agenda/CompletionEvidence.ts";
import * as ServerConfig from "../config.ts";
import { readLiveServerRuntimeState } from "../serverRuntimeState.ts";
import { authLocationFlags, resolveCliAuthConfig } from "./config.ts";

class AgendaReplayError extends Schema.TaggedError<AgendaReplayError>()("AgendaReplayError", {
  detail: Schema.String,
}) {
  override readonly [Runtime.errorReported] = false;
  override get message(): string {
    return this.detail;
  }
}

const decodePack = Schema.decodeEffect(Schema.fromJsonString(AgendaAssistantPack));
const encodeLine = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const replayCommand = Command.make("replay", {
  ...authLocationFlags,
  pack: Flag.String("pack").pipe(Flag.withDescription("The assistant pack JSON file.")),
  turnPack: Flag.String("turn-pack").pipe(
    Flag.withDescription(
      "With --build-only, use this progress pack for turns and --pack for requests.",
    ),
    Flag.optional,
  ),
  matchPack: Flag.String("match-pack").pipe(
    Flag.withDescription("The match step's pack JSON file; without it the step is skipped."),
    Flag.optional,
  ),
  since: Flag.String("since").pipe(
    Flag.withDescription("Read messages created at or after this ISO time."),
    Flag.optional,
  ),
  until: Flag.String("until").pipe(
    Flag.withDescription("Read messages created at or before this ISO time."),
    Flag.optional,
  ),
  thread: Flag.String("thread").pipe(Flag.withDescription("Only this thread."), Flag.optional),
  fromSequence: Flag.Int("from-sequence").pipe(
    Flag.withDescription("The first committed position; 0 includes messages older than positions."),
    Flag.withDefault(0),
  ),
  uptoSequence: Flag.Int("upto-sequence").pipe(
    Flag.withDescription("The last committed position to include, inclusive."),
    Flag.optional,
  ),
  maxPasses: Flag.Int("max-passes").pipe(Flag.withDefault(20)),
  endpoint: Flag.String("endpoint").pipe(
    Flag.withDescription(
      "Model endpoint ending in /v1 (a model bridge, OpenRouter); the key is read from MODEL_API_KEY. Without it the model is the copy's Agenda assistant or text generation selection.",
    ),
    Flag.optional,
  ),
  protocol: Flag.Literals("protocol", ["anthropic", "openai"]).pipe(
    Flag.withDescription("anthropic: Messages API; openai: chat completions."),
    Flag.withDefault("anthropic"),
  ),
  model: Flag.String("model").pipe(
    Flag.withDescription("The model at --endpoint."),
    Flag.withDefault("claude-haiku-5-5"),
  ),
  buildOnly: Flag.Boolean("build-only").pipe(
    Flag.withDescription("Build the prompts without a model call."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    "Run an Agenda assistant pack over the stored messages of a copied state directory and print one JSON line per pass. Opens the database read-only, writes nothing to it, and refuses a directory a running server holds. Make the copy with VACUUM INTO on a read-only connection to the live statev2.sqlite.",
  ),
  Command.withHandler(
    Effect.fn("cli.agenda.replay")(
      function* (flags) {
        if (Option.isSome(flags.turnPack) && !flags.buildOnly) {
          return yield* new AgendaReplayError({ detail: "--turn-pack requires --build-only." });
        }
        if (Option.isSome(flags.uptoSequence) && flags.uptoSequence.value < flags.fromSequence) {
          return yield* new AgendaReplayError({
            detail: "--upto-sequence must be at least --from-sequence.",
          });
        }
        const config = yield* resolveCliAuthConfig(flags, yield* GlobalFlag.LogLevel, {
          quietLogs: true,
          prepareDirectories: false,
        });
        yield* Effect.gen(function* () {
          const { dbPath, serverRuntimeStatePath } = yield* ServerConfig.ServerConfig;
          const fs = yield* FileSystem.FileSystem;
          if (Option.isSome(yield* readLiveServerRuntimeState(serverRuntimeStatePath))) {
            return yield* new AgendaReplayError({
              detail: `A running server holds ${dbPath}; replay reads only a copy (VACUUM INTO from a read-only connection, in another directory).`,
            });
          }
          if (!(yield* fs.exists(dbPath))) {
            return yield* new AgendaReplayError({ detail: `No database at ${dbPath}.` });
          }
          const pack = yield* fs.readFileString(flags.pack).pipe(Effect.flatMap(decodePack));
          const turnPack = Option.isSome(flags.turnPack)
            ? yield* fs.readFileString(flags.turnPack.value).pipe(Effect.flatMap(decodePack))
            : undefined;
          const matchPack = Option.isSome(flags.matchPack)
            ? yield* fs.readFileString(flags.matchPack.value).pipe(Effect.flatMap(decodePack))
            : undefined;
          const apiKey = yield* Config.option(Config.Redacted("MODEL_API_KEY"));
          if (!flags.buildOnly && Option.isSome(flags.endpoint) && Option.isNone(apiKey)) {
            return yield* new AgendaReplayError({ detail: "--endpoint needs MODEL_API_KEY." });
          }
          const { runReplay } = yield* Effect.promise(() => import("../agenda/replayCli.ts"));
          const endpoint =
            flags.buildOnly || Option.isNone(flags.endpoint) || Option.isNone(apiKey)
              ? null
              : {
                  protocol: flags.protocol,
                  url: flags.endpoint.value.replace(/\/$/, ""),
                  apiKey: apiKey.value,
                  model: flags.model,
                };
          const result = yield* runReplay(
            yield* ServerConfig.ServerConfig,
            {
              fromSequence: flags.fromSequence,
              ...Option.match(flags.uptoSequence, {
                onNone: () => ({}),
                onSome: (uptoSequence) => ({ uptoSequence }),
              }),
              pack,
              ...(matchPack === undefined ? {} : { matchPack }),
              ...Option.match(flags.since, { onNone: () => ({}), onSome: (since) => ({ since }) }),
              ...Option.match(flags.until, { onNone: () => ({}), onSome: (until) => ({ until }) }),
              ...Option.match(flags.thread, {
                onNone: () => ({}),
                onSome: (thread) => ({ threadId: ThreadId.make(thread) }),
              }),
              maxPasses: flags.maxPasses,
              buildOnly: flags.buildOnly,
            },
            endpoint,
            turnPack,
          );
          for (const pass of result.passes) yield* Console.log(yield* encodeLine(pass));
          yield* Console.log(
            yield* encodeLine({
              kind: "end",
              passes: result.passes.length,
              truncated: result.truncated,
              planned: result.planned,
            }),
          );
        }).pipe(
          Effect.provide(ServerConfig.layer(config)),
          Effect.provideService(References.MinimumLogLevel, "Error"),
        );
      },
      Effect.catch((error) => {
        const detail = `Could not replay: ${String(error.message).split("\n")[0]}`;
        return Console.error(detail).pipe(
          Effect.andThen(Effect.fail(new AgendaReplayError({ detail }))),
        );
      }),
    ),
  ),
);

const completionEvidenceCommand = Command.make("completion-evidence", {
  ...authLocationFlags,
  thread: Flag.String("thread"),
  run: Flag.String("run"),
}).pipe(
  Command.withDescription("Read the Agenda assistant's stored goal evidence for a settled turn."),
  Command.withHandler(
    Effect.fn("cli.agenda.completionEvidence")(function* (flags) {
      const config = yield* resolveCliAuthConfig(flags, yield* GlobalFlag.LogLevel, {
        quietLogs: true,
        prepareDirectories: false,
      });
      yield* Effect.gen(function* () {
        const { dbPath } = yield* ServerConfig.ServerConfig;
        const evidence = yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          return yield* readAgendaCompletionEvidence(sql, {
            threadId: ThreadId.make(flags.thread),
            runId: RunId.make(flags.run),
          });
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath, readonly: true })));
        yield* Console.log(yield* encodeLine(evidence));
      }).pipe(Effect.provide(ServerConfig.layer(config)));
    }),
  ),
);

export const agendaCommand = Command.make("agenda").pipe(
  Command.withDescription("The Agenda's assistant, run from the command line."),
  Command.withSubcommands([replayCommand, completionEvidenceCommand]),
);
