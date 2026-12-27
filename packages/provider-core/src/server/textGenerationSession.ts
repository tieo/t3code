import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

/**
 * A runner whose provider keeps a one-shot text call in its own history reports the native session
 * here, so the usage it leaves there can be told apart by project. The default drops the report.
 */
export const TextGenerationSession = Context.Reference<(nativeId: string) => Effect.Effect<void>>(
  "@t3tools/provider-core/server/TextGenerationSession",
  { defaultValue: () => () => Effect.void },
);
