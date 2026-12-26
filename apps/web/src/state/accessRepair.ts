import {
  type AccessRepairOutcome,
  repairEnvironmentAccess,
  resolveAccessRoute,
} from "@t3tools/client-runtime/access-repair";

import { connectPairing } from "../connection/onboarding";
import { submitServerAuthCredential } from "../environments/primary/auth";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readPrimaryEnvironmentId } from "./environments";
import { peerLinkEnvironment } from "./peerLinks";
import { environmentPresentations } from "./presentation";
import { readPreparedConnection } from "./session";
import { useAtomCommand } from "./use-atom-command";
import type { AuthEnvironmentScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

/** Pairs the environment's listed entry again with a code, keeping its id and everything on it. */
export function useRepairEnvironmentAccess() {
  const quiet = { reportFailure: false, reportDefect: false } as const;
  const pair = useAtomCommand(connectPairing, quiet);
  const pairForward = useAtomCommand(peerLinkEnvironment.pairForward, quiet);
  return async (input: {
    readonly environmentId: EnvironmentId;
    readonly pairingCode: string | null;
    readonly missing: ReadonlyArray<AuthEnvironmentScope>;
  }): Promise<AccessRepairOutcome> => {
    const presentations = appAtomRegistry.get(environmentPresentations.presentationsAtom);
    const connections = [...presentations.keys()].flatMap((environmentId) => {
      const prepared = readPreparedConnection(environmentId);
      return prepared === null ? [] : [{ environmentId, httpBaseUrl: prepared.httpBaseUrl }];
    });
    const route = resolveAccessRoute({
      environmentId: input.environmentId,
      primaryEnvironmentId: readPrimaryEnvironmentId(),
      httpBaseUrl: readPreparedConnection(input.environmentId)?.httpBaseUrl ?? null,
      connections,
    });
    if (route === null) return { type: "failed" };
    return repairEnvironmentAccess({
      route,
      pairingCode: input.pairingCode,
      missing: input.missing,
      pairPrimary: (pairingCode) =>
        submitServerAuthCredential(pairingCode).then(
          () => {
            // The page's socket and cached grants belong to the session just replaced.
            window.location.reload();
            return true;
          },
          () => false,
        ),
      pair: async ({ host, pairingCode }) =>
        (await pair({ host, pairingCode, expectedEnvironmentId: input.environmentId }))._tag ===
        "Success",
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
