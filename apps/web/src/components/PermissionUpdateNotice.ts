import { sessionHasLegacyPermissions, type EnvironmentId } from "@t3tools/contracts";
import { msg } from "gt-react";
import * as Schema from "effect/Schema";
import { Atom } from "effect/reactivity";

import { getLocalStorageItem, setLocalStorageItem } from "../hooks/useLocalStorage";
import { m } from "../i18n/messages";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentSummaries } from "../state/presentation";
import { environmentSession } from "../state/session";
import { environmentAccessRequestAtom } from "./settings/EnvironmentAccessDialog";
import { toastManager } from "./ui/toast";

interface LegacyPermissionEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}

/** Environments whose settled session still carries pre-scope permissions. */
const legacyPermissionEnvironmentsAtom = Atom.make((get) =>
  get(environmentSummaries.identitiesAtom).filter(({ environmentId }) => {
    const session = get(environmentSession.sessionStateAtom(environmentId));
    return (
      session._tag === "Success" && !session.waiting && sessionHasLegacyPermissions(session.value)
    );
  }),
).pipe(Atom.withLabel("web-legacy-permission-environments"));

/** Environments not yet known to have scoped permissions; any other shown notice is withdrawn. */
const unscopedEnvironmentIdsAtom = Atom.make((get) =>
  get(environmentSummaries.environmentIdsAtom).filter((environmentId) => {
    const session = get(environmentSession.sessionStateAtom(environmentId));
    return (
      session._tag !== "Success" || session.waiting || sessionHasLegacyPermissions(session.value)
    );
  }),
).pipe(Atom.withLabel("web-unscoped-permission-environment-ids"));

const dismissalKey = (environmentId: EnvironmentId) =>
  `t3code:permission-update:v1:${environmentId}`;

/** Shows the notice and returns a withdraw that closes it without recording a dismissal. */
function showPermissionNotice({ environmentId, label }: LegacyPermissionEnvironment) {
  const key = dismissalKey(environmentId);
  let withdrawn = false;
  const persistDismissal = () => {
    if (withdrawn) return;
    try {
      setLocalStorageItem(key, true, Schema.Boolean);
    } catch {}
  };
  const dismiss = () => {
    persistDismissal();
    toastManager.close(id);
  };
  const id = toastManager.add({
    title: m(msg`Permissions have changed for ${{ label }}`),
    description: m(
      msg(
        "This connection still uses the old permissions, so some actions may no longer be available. Pair again using a new link with the permissions you need.",
      ),
    ),
    timeout: 0,
    onClose: persistDismissal,
    actionProps: {
      children: m(msg("Get access")),
      onClick: () => {
        // Not a dismissal: if the user stops short of pairing, the notice returns next launch.
        withdrawn = true;
        toastManager.close(id);
        appAtomRegistry.set(environmentAccessRequestAtom, { environmentId, label });
      },
    },
    data: {
      actionLayout: "stacked-end",
      secondaryActionProps: { children: m(msg("Dismiss")), onClick: dismiss },
      secondaryActionVariant: "ghost",
    },
  });
  return () => {
    withdrawn = true;
    toastManager.close(id);
  };
}

/**
 * Asks once per environment, until dismissed, to re-pair a connection that predates scoped
 * permissions. Removing it, or pairing it again with scoped permissions, withdraws its notice.
 */
export function startPermissionUpdateNotices(): () => void {
  const shown = new Map<EnvironmentId, () => void>();
  const stopShowing = appAtomRegistry.subscribe(
    legacyPermissionEnvironmentsAtom,
    (environments) => {
      for (const environment of environments) {
        if (shown.has(environment.environmentId)) continue;
        try {
          if (getLocalStorageItem(dismissalKey(environment.environmentId), Schema.Boolean))
            continue;
        } catch {}
        shown.set(environment.environmentId, showPermissionNotice(environment));
      }
    },
    { immediate: true },
  );
  const stopWithdrawing = appAtomRegistry.subscribe(
    unscopedEnvironmentIdsAtom,
    (environmentIds) => {
      const present = new Set(environmentIds);
      for (const [environmentId, withdraw] of shown) {
        if (present.has(environmentId)) continue;
        shown.delete(environmentId);
        withdraw();
      }
    },
  );
  return () => {
    stopShowing();
    stopWithdrawing();
  };
}
