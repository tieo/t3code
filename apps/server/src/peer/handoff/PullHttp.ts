import * as Layer from "effect/Layer";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import {
  HttpIncomingMessage,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as PullProtocol from "./PullProtocol.ts";
import * as ThreadHandoff from "./ThreadHandoff.ts";

const headers = { "cache-control": "no-store" };

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const handoff = yield* ThreadHandoff.ThreadHandoff;
    return HttpRouter.add(
      "POST",
      PullProtocol.route,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const auth = yield* EnvironmentAuth.EnvironmentAuth;
        const settings = yield* ServerSettings.ServerSettingsService;

        const denied = HttpServerResponse.empty({ status: 403, headers });
        if (request.headers.origin !== undefined) return denied;
        const verify = auth.authenticateMcpClient(request, { renew: false }).pipe(Effect.option);
        const caller = yield* verify;
        if (
          caller._tag === "None" ||
          !caller.value.peerLink ||
          caller.value.access !== "full-access" ||
          !caller.value.peerEnvironmentId
        )
          return denied;
        const enabled = settings.getSettings.pipe(
          Effect.map((s) => s.linkedEnvironmentsEnabled),
          Effect.orElseSucceed(() => false),
        );
        if (!(yield* enabled)) return denied;
        const input = yield* HttpServerRequest.schemaBodyJson(PullProtocol.Request).pipe(
          Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(8192)),
          Effect.option,
        );
        if (input._tag === "None") return HttpServerResponse.empty({ status: 400, headers });
        const result = yield* handoff.answerPull(caller.value, input.value).pipe(Effect.result);
        if (result._tag === "Failure")
          return HttpServerResponse.text(result.failure.message.slice(0, 512), {
            status: 409,
            headers,
          });
        if (input.value.step === "export") {
          const current = yield* verify;
          if (
            current._tag === "None" ||
            current.value.sessionId !== caller.value.sessionId ||
            current.value.access !== "full-access" ||
            !(yield* enabled)
          )
            return denied;
        }
        return HttpServerResponse.uint8Array(result.success, { headers });
      }),
    );
  }),
);
