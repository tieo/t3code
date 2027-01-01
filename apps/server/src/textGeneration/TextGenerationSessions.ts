import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

/** Remembers which project a one-shot text call was for. The default remembers nothing. */
export class TextGenerationSessions extends Context.Reference<{
  readonly record: (session: {
    readonly driver: ProviderDriverKind;
    readonly nativeId: string;
    readonly projectId: ProjectId;
  }) => Effect.Effect<void>;
}>("t3/textGeneration/TextGenerationSessions", {
  defaultValue: () => ({ record: () => Effect.void }),
}) {}

export const layer = Layer.effect(
  TextGenerationSessions,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return {
      record: Effect.fn("TextGenerationSessions.record")(function* ({
        driver,
        nativeId,
        projectId,
      }) {
        yield* sql`
          INSERT OR REPLACE INTO text_generation_sessions (driver, native_id, project_id)
          VALUES (${driver}, ${nativeId}, ${projectId})
        `.pipe(
          // The text itself is what the caller waits for; only its usage loses the project.
          Effect.catch((cause) =>
            Effect.logError("could not record the project of a text call", { driver, cause }),
          ),
        );
      }),
    };
  }),
);
