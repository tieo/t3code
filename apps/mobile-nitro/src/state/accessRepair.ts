import {
  type AccessRepairOutcome,
  repairEnvironmentAccess,
  resolveAccessRoute,
} from "@t3tools/client-runtime/access-repair";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import * as Option from "effect/Option";

import { buildPairingUrl } from "../features/settings/pairing.ts";
import { connectExpectedPairingUrl, environmentPresentations } from "./environments.ts";
import { peerLinkEnvironment } from "./peerLinks.ts";
import { appAtomRegistry } from "./registry.ts";
import { environmentSession } from "./server.ts";
import type { AuthEnvironmentScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

const quiet = { reportFailure: false, reportDefect: false } as const;

const preparedHttpBaseUrl = (environmentId: EnvironmentId) =>
  Option.getOrNull(
    appAtomRegistry.get(environmentSession.preparedConnectionValueAtom(environmentId)),
  )?.httpBaseUrl ?? null;

/** Pairs the environment's listed entry again with a code, keeping its id and everything on it. */
export async function repairAccess(input: {
  readonly environmentId: EnvironmentId;
  readonly pairingCode: string | null;
  readonly missing: ReadonlyArray<AuthEnvironmentScope>;
}): Promise<AccessRepairOutcome> {
  const presentations = appAtomRegistry.get(environmentPresentations.presentationsAtom);
  const connections = [...presentations.keys()].flatMap((environmentId) => {
    const httpBaseUrl = preparedHttpBaseUrl(environmentId);
    return httpBaseUrl === null ? [] : [{ environmentId, httpBaseUrl }];
  });
  const route = resolveAccessRoute({
    environmentId: input.environmentId,
    // The app serves no environment of its own.
    primaryEnvironmentId: null,
    httpBaseUrl: preparedHttpBaseUrl(input.environmentId),
    connections,
  });
  if (route === null) return { type: "failed" };
  return repairEnvironmentAccess({
    route,
    pairingCode: input.pairingCode,
    missing: input.missing,
    pairPrimary: async () => false,
    pair: async ({ host, pairingCode }) =>
      (
        await runAtomCommand(
          appAtomRegistry,
          connectExpectedPairingUrl,
          {
            pairingUrl: buildPairingUrl(host, pairingCode),
            expectedEnvironmentId: input.environmentId,
          },
          quiet,
        )
      )._tag === "Success",
    requestForwardPairing: async (viaEnvironmentId, pairingCode) => {
      const result = await runAtomCommand(
        appAtomRegistry,
        peerLinkEnvironment.pairForward,
        {
          environmentId: viaEnvironmentId,
          input: {
            environmentId: input.environmentId,
            ...(pairingCode === null ? {} : { pairingCode }),
          },
        },
        quiet,
      );
      return result._tag === "Success" ? result.value : null;
    },
  });
}
