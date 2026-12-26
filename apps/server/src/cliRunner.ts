import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NetService from "@t3tools/shared/Net";
import * as Cause from "effect/Cause";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as References from "effect/References";
import * as Runtime from "effect/Runtime";
import type * as Scope from "effect/Scope";

import { confirmCliInstall, inTerminalForeground, offerCliInstall } from "./cli/install.ts";
import { extendConnectionAttemptTimeout, keepOutboundFetchOnHttp1 } from "./outboundHttp.ts";
import { CLI_LOCK_TIMEOUT_MESSAGE, isLockTimeout } from "./persistence/cliLockTimeout.ts";

const layerCliRuntime = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  NetService.layer,
  FetchHttpClient.layer,
);

/**
 * Runs a command tree's `Command.run` on this process's arguments, the same way for the full and
 * the tools CLI.
 */
export function runCommandLine<E>(
  run: Effect.Effect<void, E, Layer.Success<typeof layerCliRuntime> | Scope.Scope>,
) {
  extendConnectionAttemptTimeout();
  keepOutboundFetchOnHttp1();
  offerCliInstall({
    args: process.argv.slice(2),
    // A child started over IPC (a service launcher) has no one to answer.
    interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY) && process.send === undefined,
    foreground: inTerminalForeground,
    confirm: confirmCliInstall,
  }).pipe(
    // The offer handles its own errors; even an unexpected defect must not stop the command.
    Effect.catchDefect(() => Effect.succeed(true)),
    Effect.flatMap((proceed) =>
      proceed
        ? run.pipe(
            Effect.catchIf(isLockTimeout, () =>
              Console.error(CLI_LOCK_TIMEOUT_MESSAGE).pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    process.exitCode = 1;
                  }),
                ),
              ),
            ),
          )
        : Effect.sync(() => {
            process.exitCode = 130;
          }),
    ),
    Effect.scoped,
    Effect.provide(layerCliRuntime),
    // runMain reports a fatal error with console.log, which corrupts `--json` output on stdout.
    Effect.tapCause((cause) =>
      Cause.hasInterruptsOnly(cause) || !Runtime.getErrorReported(Cause.squash(cause))
        ? Effect.void
        : Effect.logError(cause).pipe(Effect.provideService(References.LogToStderr, true)),
    ),
    NodeRuntime.runMain({ disableErrorReporting: true }),
  );
}
