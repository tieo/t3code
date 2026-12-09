import { OrchestratorMcpFailure, type TellUserInput } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import * as InfoItems from "../../../infoItems/InfoItems.ts";
import { limitResetFor } from "../../../infoItems/limitEta.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const infoFailure = (error: InfoItems.InfoItemRefusedError | InfoItems.InfoItemsStorageError) =>
  new OrchestratorMcpFailure({
    code: error._tag === "InfoItemRefusedError" ? "invalid_request" : "orchestration_error",
    message: error.message,
  });

export const tellUser = Effect.fn("InfoItems.mcp.tellUser")(function* (input: TellUserInput) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const threadId = scope.thread?.threadId ?? null;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const shell =
    threadId === null
      ? null
      : yield* threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));
  // A limit's end is a fact T3 reads from the provider, so it beats what the agent leaves out.
  const registry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
  const providers =
    registry._tag === "Some" ? yield* registry.value.getProviders : ([] as const);
  const knownEta =
    input.eta === undefined
      ? limitResetFor(input.key, providers, DateTime.toEpochMillis(yield* DateTime.now))
      : undefined;
  const infos = yield* InfoItems.InfoItems;
  return yield* infos
    .tell({
      threadId,
      input,
      knownEta,
      ...(shell === null ? {} : { model: shell.modelSelection.model }),
    })
    .pipe(Effect.mapError(infoFailure));
});

export const infoMissRates = Effect.fn("InfoItems.mcp.missRates")(function* () {
  const infos = yield* InfoItems.InfoItems;
  const models = yield* infos.missRates().pipe(Effect.mapError(infoFailure));
  return { models };
});
