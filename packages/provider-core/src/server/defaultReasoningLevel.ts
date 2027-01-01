import * as Effect from "effect/Effect";

import type * as ProviderHost from "./ProviderHost.ts";
import { DEFAULT_REASONING_LEVEL, type DefaultReasoningLevel } from "@t3tools/contracts/model";

/** The server-wide default reasoning level now; a settings read that fails reads as the built-in one. */
export const readDefaultReasoningLevel = (
  host: ProviderHost.ProviderHost["Service"],
): Effect.Effect<DefaultReasoningLevel> =>
  host.settings.get.pipe(
    Effect.map((settings) => settings.defaultReasoningLevel ?? DEFAULT_REASONING_LEVEL),
    Effect.orElseSucceed(() => DEFAULT_REASONING_LEVEL),
  );
