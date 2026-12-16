import {
  type InfoItemsHistoryResult,
  type InfoItemsListInput,
  OrchestratorMcpFailure,
  type TellUserInput,
} from "@t3tools/contracts";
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

/**
 * Who a call speaks for. A session changes only the cards it made, and so does a linked
 * environment or an outside client; a full-access client is the operator, like the CLI.
 */
const actorOf = (scope: McpInvocationContext.McpInvocationScope): InfoItems.InfoItemActor => {
  if (scope.thread !== undefined) {
    return { by: `thread:${scope.thread.threadId}`, mayChangeAny: false };
  }
  const client = scope.client;
  if (client === undefined) return { by: "operator", mayChangeAny: false };
  if (client.linked === true) return { by: `link:${client.sessionId}`, mayChangeAny: false };
  return client.access === "full-access"
    ? { by: "operator", mayChangeAny: true }
    : { by: `client:${client.sessionId}`, mayChangeAny: false };
};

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
  const providers = registry._tag === "Some" ? yield* registry.value.getProviders : ([] as const);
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
      actor: actorOf(scope),
      ...(shell === null ? {} : { model: shell.modelSelection.model }),
    })
    .pipe(Effect.mapError(infoFailure));
});

export const infoMissRates = Effect.fn("InfoItems.mcp.missRates")(function* () {
  const infos = yield* InfoItems.InfoItems;
  const models = yield* infos.missRates().pipe(Effect.mapError(infoFailure));
  return { models };
});

export const infoItemList = Effect.fn("InfoItems.mcp.list")(function* (input: InfoItemsListInput) {
  const infos = yield* InfoItems.InfoItems;
  const items =
    input.state === "all"
      ? yield* infos.listHistory().pipe(Effect.mapError(infoFailure))
      : (yield* infos.listLive().pipe(Effect.mapError(infoFailure))).items;
  return { items } satisfies InfoItemsHistoryResult;
});
