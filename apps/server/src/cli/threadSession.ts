import { AuthMcpClientSubject } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as References from "effect/References";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import { CLI_SESSION_TTL, reuseCliSession } from "./cliSession.ts";

/**
 * Signs the thread CLI in through the database: checks the kept session and issues a new one
 * when it is gone. Loaded only when the kept token cannot be used as is, since the auth layer
 * pulls in the persistence and migration modules.
 */
export const issueThreadCliToken = Effect.fn("cli.thread.issueToken")(
  function* (input: {
    readonly config: ServerConfig.ServerConfig["Service"];
    readonly key: string;
    readonly label: string;
    readonly keyedDelivery: boolean;
    readonly minimumLogLevel: ServerConfig.ServerConfig["Service"]["logLevel"];
  }) {
    const environmentAuth = yield* EnvironmentAuth.EnvironmentAuth;
    return yield* reuseCliSession({
      key: input.key,
      fits: (session) =>
        session.subject === AuthMcpClientSubject &&
        session.agentAccess === "full-access" &&
        session.peerLink !== true &&
        session.client.label === input.label,
      issue: environmentAuth.issueMcpClientSession({
        label: input.label,
        ...(input.keyedDelivery ? { localThreadCli: true as const } : {}),
        // The CLI runs as the machine's owner. New threads still start at
        // the project's default mode, never at this ceiling by default.
        access: "full-access",
        peerLink: false,
        client: { deviceType: "bot" },
        ttl: CLI_SESSION_TTL,
      }),
      revoke: environmentAuth.revokeSession,
    });
  },
  (effect, input) =>
    effect.pipe(
      Effect.provide(
        EnvironmentAuth.layerRuntime.pipe(
          Layer.provide(ServerConfig.layer(input.config)),
          Layer.provide(Layer.succeed(References.MinimumLogLevel, input.minimumLogLevel)),
        ),
      ),
    ),
);
