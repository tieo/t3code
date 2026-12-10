import {
  type AccessRepairOutcome,
  repairEnvironmentAccess,
  resolveAccessRoute,
} from "@t3tools/client-runtime/access-repair";
import type { AuthEnvironmentScope, EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";

import { connectPairingUrl } from "../connection/onboarding";
import { buildPairingUrl } from "../features/connection/pairing";
import { appAtomRegistry } from "./atom-registry";
import { peerLinkEnvironment } from "./peerLinks";
import { environmentPresentations } from "./presentation";
import { environmentSession } from "./session";
import { useAtomCommand } from "./use-atom-command";

const preparedHttpBaseUrl = (environmentId: EnvironmentId) =>
  Option.getOrNull(
    appAtomRegistry.get(environmentSession.preparedConnectionValueAtom(environmentId)),
  )?.httpBaseUrl ?? null;

/** Pairs the environment's listed entry again with a code, keeping its id and everything on it. */
export function useRepairEnvironmentAccess() {
  const quiet = { reportFailure: false, reportDefect: false } as const;
  const pair = useAtomCommand(connectPairingUrl, quiet);
  const pairForward = useAtomCommand(peerLinkEnvironment.pairForward, quiet);
  return async (input: {
    readonly environmentId: EnvironmentId;
    readonly pairingCode: string | null;
    readonly missing: ReadonlyArray<AuthEnvironmentScope>;
  }): Promise<AccessRepairOutcome> => {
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
          await pair({
            pairingUrl: buildPairingUrl(host, pairingCode),
            expectedEnvironmentId: input.environmentId,
          })
        )._tag === "Success",
      requestForwardPairing: async (viaEnvironmentId, pairingCode) => {
        const result = await pairForward({
          environmentId: viaEnvironmentId,
          input: {
            environmentId: input.environmentId,
            ...(pairingCode === null ? {} : { pairingCode }),
          },
        });
        return result._tag === "Success" ? result.value : null;
      },
    });
  };
}
