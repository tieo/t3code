import {
  EnvironmentHttpForbiddenError,
  EnvironmentHttpInternalServerError,
  EnvironmentHttpUnauthorizedError,
} from "@t3tools/contracts/environmentConnectHttp";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import * as Effect from "effect/Effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as LinkerOutbox from "./LinkerOutbox.ts";
import * as PeerClientPairing from "./PeerClientPairing.ts";

// The response is a credential.
const noStore = HttpEffect.appendPreResponseHandler((_request, response) =>
  Effect.succeed(
    HttpServerResponse.setHeaders(response, { "cache-control": "no-store", pragma: "no-cache" }),
  ),
);

/**
 * A link session is accepted on `/mcp` and here, nowhere else. This is a route and not an MCP
 * tool so that no agent's tool list can hold it: thread credentials never authenticate here.
 */
export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "peerLink",
  Effect.fnUntraced(function* (handlers) {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const issuer = yield* PeerClientPairing.PeerClientPairingIssuer;
    const outbox = yield* LinkerOutbox.LinkerOutbox;
    /** The link session of a request, or why it is refused; the pull and its answer accept no other. */
    const linkSession = Effect.fn("environment.peerLink.session")(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      if (request.headers.origin !== undefined) {
        return yield* new EnvironmentHttpForbiddenError({
          message: "This route does not accept browser requests.",
        });
      }
      // Waiting here for a message is not use of the link: an idle linking environment must not keep it alive.
      const caller = yield* auth.authenticateMcpClient(request, { renew: false }).pipe(
        Effect.mapError((error) =>
          EnvironmentAuth.isServerAuthCredentialError(error)
            ? new EnvironmentHttpUnauthorizedError({
                message: "Only a linked environment's session is accepted here.",
              })
            : new EnvironmentHttpInternalServerError({
                message: "The session could not be checked.",
              }),
        ),
      );
      if (!caller.peerLink) {
        return yield* new EnvironmentHttpForbiddenError({
          message: "Only a linked environment's session is accepted here.",
        });
      }
      return caller;
    });
    return handlers
      .handle(
        "outboxPull",
        Effect.fn("environment.peerLink.outboxPull")(function* (args) {
          const caller = yield* linkSession();
          if (caller.peerEnvironmentId === undefined) {
            return yield* new EnvironmentHttpForbiddenError({
              message:
                "This link does not name the environment that made it, so it cannot carry messages back. Link again.",
            });
          }
          return yield* outbox.pull(
            {
              sessionId: caller.sessionId,
              environmentId: caller.peerEnvironmentId,
              label: caller.label,
            },
            args.payload,
          );
        }),
      )
      .handle(
        "outboxAck",
        Effect.fn("environment.peerLink.outboxAck")(function* (args) {
          const caller = yield* linkSession();
          return yield* outbox.ack(caller.sessionId, args.payload);
        }),
      )
      .handle(
        "access",
        Effect.fn("environment.peerLink.access")(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          if (request.headers.origin !== undefined) {
            return yield* new EnvironmentHttpForbiddenError({
              message: "This route does not accept browser requests.",
            });
          }
          const caller = yield* auth.authenticateMcpClient(request, { renew: false }).pipe(
            Effect.mapError((error) =>
              EnvironmentAuth.isServerAuthCredentialError(error)
                ? new EnvironmentHttpUnauthorizedError({
                    message: "Only a linked environment's session is accepted here.",
                  })
                : new EnvironmentHttpInternalServerError({
                    message: "The session could not be checked.",
                  }),
            ),
          );
          if (!caller.peerLink) {
            return yield* new EnvironmentHttpForbiddenError({
              message: "Only a linked environment's session is accepted here.",
            });
          }
          return { access: caller.access };
        }),
      )
      .handle(
        "clientPairing",
        Effect.fn("environment.peerLink.clientPairing")(function* (args) {
          const request = yield* HttpServerRequest.HttpServerRequest;
          yield* noStore;
          // A browser never holds a link's token; refuse one before reading credentials, as `/mcp` does.
          if (request.headers.origin !== undefined) {
            return yield* new EnvironmentHttpForbiddenError({
              message: "This route does not accept browser requests.",
            });
          }
          return yield* auth.authenticateMcpClient(request).pipe(
            Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, () =>
              Effect.fail(
                new EnvironmentHttpInternalServerError({
                  message: "The session could not be checked.",
                }),
              ),
            ),
            Effect.flatMap((caller) => issuer.issue(caller, args.payload)),
            Effect.catchIf(EnvironmentAuth.isServerAuthCredentialError, () =>
              Effect.fail(
                new EnvironmentHttpUnauthorizedError({
                  message: "Only a linked environment's session is accepted here.",
                }),
              ),
            ),
            Effect.catchTags({
              PeerClientPairingRefused: (error) =>
                Effect.fail(new EnvironmentHttpForbiddenError({ message: error.message })),
            }),
            Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (cause) =>
              Effect.logError("Could not mint a client pairing for a linked environment.", {
                cause,
              }).pipe(
                Effect.andThen(
                  Effect.fail(
                    new EnvironmentHttpInternalServerError({
                      message: "The pairing could not be created.",
                    }),
                  ),
                ),
              ),
            ),
          );
        }),
      );
  }),
);
