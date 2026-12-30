import { reportClientError } from "@t3tools/client-runtime/errorReporting";
import { getMessages, msg } from "gt-react";

import { appAtomRegistry, subscribeAtomChanges } from "../rpc/atomRegistry";
import { primaryEnvironmentIdAtom } from "../state/primaryEnvironment";
import { primaryServerConfigAtom, primaryServerConfigEventAtom } from "../state/server";
import { KeybindingsConfigWarning } from "./KeybindingsConfigWarning";
import { createKeybindingsUpdateToastController } from "./KeybindingsUpdateToast.logic";
import { stackedThreadToast, toastManager } from "./ui/toast";

export function startKeybindingsUpdateToasts(): () => void {
  const controller = createKeybindingsUpdateToastController({});
  return subscribeAtomChanges(primaryServerConfigEventAtom, async (event) => {
    const decision = controller.handle(event);
    if (!decision) return;

    if (decision._tag === "Success") return;

    const serverConfig = appAtomRegistry.get(primaryServerConfigAtom);
    const environmentId = appAtomRegistry.get(primaryEnvironmentIdAtom);
    // The reporter dedupes repeat fingerprints for a day; never let a bad
    // keybindings file stay only a toast nobody triages.
    reportClientError(
      {
        kind: "keybindings-invalid",
        level: "warning",
        message: decision.message,
      },
      environmentId ?? undefined,
    );
    toastManager.add(
      stackedThreadToast({
        type: "warning",
        title: (await getMessages())(msg("Invalid keybindings configuration")),
        description: (
          <KeybindingsConfigWarning
            message={decision.message}
            environmentId={environmentId}
            configPath={serverConfig?.keybindingsConfigPath ?? null}
            availableEditors={serverConfig?.availableEditors ?? []}
          />
        ),
      }),
    );
  });
}
