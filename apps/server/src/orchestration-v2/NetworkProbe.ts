import { PROVIDER_DEFINITIONS } from "@t3tools/contracts/model";
import { isProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as NodeDnsPromises from "node:dns/promises";
import * as NodeNet from "node:net";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

const GENERAL_HOST = "cloudflare.com";
const PROBE_TIMEOUT_MS = 5_000;

export function probeHostForDriver(driver: string): string {
  if (driver === "openai") return "api.openai.com";
  const kind = driver === "claude" || driver === "anthropic" ? "claudeAgent" : driver;
  return (
    (isProviderDriverKind(kind) ? PROVIDER_DEFINITIONS[kind]?.apiHost : undefined) ?? GENERAL_HOST
  );
}

/** Whether a host answers: a name lookup, then a TCP connect to port 443. Never spends a model turn. */
export class NetworkProbe extends Context.Service<
  NetworkProbe,
  { readonly reachable: (host: string) => Effect.Effect<boolean> }
>()("t3/orchestration-v2/NetworkProbe") {}

const connects = (address: string) =>
  new Promise<boolean>((resolve) => {
    const socket = NodeNet.connect({ host: address, port: 443, timeout: PROBE_TIMEOUT_MS });
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });

export const layer = Layer.effect(
  NetworkProbe,
  Effect.gen(function* () {
    // Dev servers script the outage with a flag file holding "up"; production never sets it.
    const flagFile = yield* Config.String("T3CODE_DEV_NETWORK_PROBE_FILE").pipe(
      Config.option,
      Config.map(Option.getOrUndefined),
    );
    const fileSystem = yield* FileSystem.FileSystem;
    const reachable = Effect.fn("NetworkProbe.reachable")(function* (host: string) {
      if (flagFile !== undefined && flagFile !== "") {
        const flag = yield* fileSystem
          .readFileString(flagFile)
          .pipe(Effect.orElseSucceed(() => ""));
        return flag.trim() === "up";
      }
      return yield* Effect.promise(async () => {
        try {
          const { address } = await NodeDnsPromises.lookup(host);
          return await connects(address);
        } catch {
          return false;
        }
      });
    });
    return NetworkProbe.of({ reachable });
  }),
);
