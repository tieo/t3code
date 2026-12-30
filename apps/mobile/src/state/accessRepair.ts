import {
  type AccessRepairOutcome,
  missingStandardScopes,
  repairEnvironmentAccess,
  resolveAccessRoute,
} from "@t3tools/client-runtime/access-repair";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import * as Option from "effect/Option";
import { getMessages, msg } from "gt-react-native";

import * as Dialog from "../components/ui/Dialog";
import { connectPairingUrl } from "../connection/onboarding";
import { buildPairingUrl } from "../features/connection/pairing";
import { appAtomRegistry } from "./atom-registry";
import { peerLinkEnvironment } from "./peerLinks";
import { environmentPresentations } from "./presentation";
import { environmentSession } from "./session";
import type { AuthEnvironmentScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

const quiet = { reportFailure: false, reportDefect: false } as const;

const preparedHttpBaseUrl = (environmentId: EnvironmentId) =>
  Option.getOrNull(
    appAtomRegistry.get(environmentSession.preparedConnectionValueAtom(environmentId)),
  )?.httpBaseUrl ?? null;

/** Pairs the environment's listed entry again with a code, keeping its id and everything on it. */
async function repairAccess(input: {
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
          connectPairingUrl,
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

const missingNow = (environmentId: EnvironmentId) => {
  const result = appAtomRegistry.get(environmentSession.sessionStateAtom(environmentId));
  return result._tag === "Success" && result.value.authenticated
    ? missingStandardScopes(result.value)
    : [];
};

/** Asks for a pairing code from the environment and pairs its listed entry again with it. */
export function askForEnvironmentAccess(input: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly onBusy?: (busy: boolean) => void;
}) {
  void getMessages().then((m) => {
    const run = async (pairingCode: string) => {
      input.onBusy?.(true);
      const outcome = await repairAccess({
        environmentId: input.environmentId,
        pairingCode,
        missing: missingNow(input.environmentId),
      });
      input.onBusy?.(false);
      if (outcome.type === "paired") return;
      Dialog.alert(
        outcome.type === "code_refused"
          ? m(msg`${{ label: input.label }} did not take that code`)
          : m(msg`Could not pair ${{ environment: input.label }} again`),
      );
    };
    Dialog.prompt({
      title: m(msg`Get full access to ${{ environment: input.label }}`),
      message: m(
        msg`Create a pairing code on ${{ environment: input.label }}, in its Settings → Sharing & access or with \`t3 auth pairing create\`, and enter it here.`,
      ),
      placeholder: m(msg`Pairing code from ${{ label: input.label }}`),
      initialValue: "",
      confirmText: m(msg("Pair again")),
      onConfirm: (value) => {
        const code = value.trim();
        if (code !== "") void run(code);
      },
    });
  });
}
