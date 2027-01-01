import { useAtomValue } from "@effect/atom-react";
import { reportAtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { useEffect } from "react";

import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSavedRemoteConnections } from "../../state/use-remote-environment-registry";
import {
  currentServerPushEndpoint,
  rememberServerPushRenewal,
  serverPushInstances,
  serverPushSubscribeInput,
  unregisterServerPush,
} from "./serverPush";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

/** Environments confirmed during this app run; one confirmation per run is enough. */
const confirmed = new Set<string>();

/**
 * Keeps this phone's server push registrations true on every start: each environment it pushes
 * from hears the current endpoint again (which also renews a subscription the server would let
 * lapse), and a registration for an environment no longer saved is dropped.
 */
export function ServerPushUpkeep() {
  const { isLoadingSavedConnection, savedConnectionsById } = useSavedRemoteConnections();
  const instances = serverPushInstances();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drops native push registrations for environments removed while no removal hook ran
  useEffect(() => {
    if (isLoadingSavedConnection) return;
    for (const instance of serverPushInstances()) {
      if (!(instance in savedConnectionsById)) unregisterServerPush(instance);
    }
  }, [isLoadingSavedConnection, savedConnectionsById]);

  return Object.values(savedConnectionsById)
    .filter((connection) => instances.includes(connection.environmentId))
    .map((connection) => (
      <ServerPushConfirm
        key={connection.environmentId}
        environmentId={connection.environmentId}
        httpBaseUrl={connection.httpBaseUrl}
      />
    ));
}

function ServerPushConfirm(props: {
  readonly environmentId: EnvironmentId;
  readonly httpBaseUrl: string;
}) {
  const { environmentId, httpBaseUrl } = props;
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const canSubscribe = useAtomValue(
    serverEnvironment.webPushSubscribe.permissionAtom(environmentId),
  );
  const subscribe = useAtomCommand(serverEnvironment.webPushSubscribe, {
    reportFailure: false,
    reportDefect: false,
  });
  const ready = config?.environment.capabilities.webPush === true && canSubscribe;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- confirms the phone's push endpoint with the server once it is connected
  useEffect(() => {
    if (!ready || confirmed.has(environmentId)) return;
    const endpoint = currentServerPushEndpoint(environmentId);
    if (endpoint === null) return;
    confirmed.add(environmentId);
    void subscribe({ environmentId, input: serverPushSubscribeInput(endpoint) }).then((result) => {
      if (result._tag === "Success") {
        if (result.value.renewToken !== undefined) {
          rememberServerPushRenewal({
            environmentId,
            httpBaseUrl,
            renewToken: result.value.renewToken,
          });
        }
        return;
      }
      // Tried again on the next start; the settings row shows the subscription as off meanwhile.
      confirmed.delete(environmentId);
      reportAtomCommandResult(result, { label: "server push confirmation" });
    });
  }, [ready, environmentId, httpBaseUrl, subscribe]);

  return null;
}
