import * as Effect from "effect/Effect";

import * as ProviderReadout from "../../../provider/ProviderReadout.ts";
import * as ProviderSignIn from "../../../provider/ProviderSignIn.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { ProvidersToolkit } from "./tools.ts";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";

const toFailure = (error: ProviderSignIn.ProviderSignInError) =>
  new OrchestratorMcpFailure({
    code: error.reason === "unavailable" ? "provider_unavailable" : "invalid_request",
    message: error.detail,
  });

const missing = (action: string, field: string) =>
  new OrchestratorMcpFailure({
    code: "invalid_request",
    message: `\`${action}\` needs \`${field}\`.`,
  });

export const layer = McpToolAccess.toLayer(ProvidersToolkit, {
  t3_providers_read: McpToolAccess.reads(({ after }) =>
    Effect.flatMap(ProviderReadout.ProviderReadout, (readout) =>
      readout.read(after === undefined ? {} : { after }),
    ),
  ),
  t3_provider_add: McpToolAccess.writesEnvironment(
    ({ driver, instanceId, home, displayName, seatGroup }) =>
      Effect.flatMap(ProviderSignIn.ProviderSignIn, (signIn) =>
        signIn.add({
          driver,
          instanceId,
          ...(home === undefined ? {} : { home }),
          ...(displayName === undefined ? {} : { displayName }),
          ...(seatGroup === undefined ? {} : { seatGroup }),
        }),
      ).pipe(Effect.mapError(toFailure)),
  ),
  t3_provider_sign_in: McpToolAccess.writesEnvironment(
    // Untraced: `code` is the provider's one-time sign-in code.
    Effect.fnUntraced(function* (input) {
      const signIn = yield* ProviderSignIn.ProviderSignIn;
      switch (input.action) {
        case "start": {
          if (input.instanceId === undefined) return yield* missing("start", "instanceId");
          return yield* signIn
            .start({
              instanceId: input.instanceId,
              ...(input.methodId === undefined ? {} : { methodId: input.methodId }),
              ...(input.expectEmail === undefined ? {} : { expectEmail: input.expectEmail }),
            })
            .pipe(Effect.mapError(toFailure));
        }
        case "verify-existing": {
          if (input.instanceId === undefined) return yield* missing(input.action, "instanceId");
          if (input.expectEmail === undefined) return yield* missing(input.action, "expectEmail");
          return yield* signIn
            .verifyExisting({ instanceId: input.instanceId, expectEmail: input.expectEmail })
            .pipe(Effect.mapError(toFailure));
        }
        case "respond": {
          if (input.authId === undefined) return yield* missing("respond", "authId");
          if (input.code === undefined) return yield* missing("respond", "code");
          return yield* signIn
            .respond({ authId: input.authId, code: input.code })
            .pipe(Effect.mapError(toFailure));
        }
        case "status":
        case "cancel": {
          if (input.authId === undefined) return yield* missing(input.action, "authId");
          return yield* signIn[input.action]({ authId: input.authId }).pipe(
            Effect.mapError(toFailure),
          );
        }
      }
    }),
  ),
});
