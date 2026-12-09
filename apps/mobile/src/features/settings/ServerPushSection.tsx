import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  settleAsyncResult,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Linking } from "react-native";

import * as Dialog from "../../components/ui/Dialog";
import { runtime } from "../../lib/runtime";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSavedRemoteConnections } from "../../state/use-remote-environment-registry";
import { requestAgentNotificationPermission } from "../agent-awareness/notificationPermissions";
import {
  currentServerPushEndpoint,
  registerServerPush,
  rememberServerPushRenewal,
  serverPushOn,
  serverPushSubscribeInput,
  serverPushSupport,
  unregisterServerPush,
} from "../agent-awareness/serverPush";
import { SettingsRow } from "./components/SettingsRow";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";

const NTFY_URL = "https://ntfy.sh/docs/subscribe/phone/";

function failureMessage(result: AtomCommandResult<unknown, unknown>): string | null {
  if (result._tag === "Success" || isAtomCommandInterrupted(result)) return null;
  const error = squashAtomCommandFailure(result);
  return error instanceof Error ? error.message : String(error);
}

/**
 * Android only: each environment whose server pushes thread alerts itself gets a switch that
 * registers this phone with a UnifiedPush app (such as ntfy) and the server.
 */
export function ServerPushSection() {
  const gt = useGT();
  const connections = Object.values(useSavedRemoteConnections().savedConnectionsById);
  const [support] = useState(serverPushSupport);
  if (support === "unsupported" || connections.length === 0) return null;
  return (
    <SettingsSection title={gt`Push from your servers`}>
      {support === "no-distributor" ? (
        <SettingsRow
          icon="arrow.down.circle"
          label={gt`Install ntfy to get alerts`}
          onPress={() => void Linking.openURL(NTFY_URL)}
        />
      ) : (
        connections.map((connection) => (
          <ServerPushRow
            key={connection.environmentId}
            environmentId={connection.environmentId}
            label={connection.environmentLabel}
            httpBaseUrl={connection.httpBaseUrl}
          />
        ))
      )}
    </SettingsSection>
  );
}

type ServerPushRowProps = {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly httpBaseUrl: string;
};

function ServerPushRow(props: ServerPushRowProps) {
  const config = useAtomValue(serverEnvironment.configValueAtom(props.environmentId));
  const canSubscribe = useAtomValue(
    serverEnvironment.webPushSubscribe.permissionAtom(props.environmentId),
  );
  return config?.environment.capabilities.webPush === true && canSubscribe ? (
    <ServerPushControl {...props} />
  ) : null;
}

function ServerPushControl({ environmentId, label, httpBaseUrl }: ServerPushRowProps) {
  const gt = useGT();
  const query = useEnvironmentQuery(
    serverEnvironment.webPushSubscriptions({ environmentId, input: {} }),
  );
  const options = { reportFailure: false, reportDefect: false };
  const getPublicKey = useAtomCommand(serverEnvironment.webPushPublicKey, options);
  const subscribe = useAtomCommand(serverEnvironment.webPushSubscribe, options);
  const unsubscribe = useAtomCommand(serverEnvironment.webPushUnsubscribe, options);
  const [local, setLocal] = useState(() => currentServerPushEndpoint(environmentId));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const on = serverPushOn(
    local,
    query.data?.subscriptions.map((subscription) => subscription.endpoint) ?? null,
  );
  const ownSubscription = query.data?.subscriptions.find(
    (subscription) => subscription.endpoint === local?.endpoint,
  );
  const lastFailed =
    ownSubscription?.lastErrorAt != null &&
    (ownSubscription.lastSuccessAt === null ||
      ownSubscription.lastErrorAt > ownSubscription.lastSuccessAt);

  const turnOn = async () => {
    const permission = await settleAsyncResult(() =>
      runtime.runPromiseExit(requestAgentNotificationPermission),
    );
    if (permission._tag === "Failure" || permission.value.type !== "granted") {
      Dialog.alert(
        gt`Notification permission needed`,
        gt`Allow notifications for ${{ product: "T3 Code" }} in system Settings.`,
        [
          { text: gt`Cancel`, style: "cancel" },
          { text: gt`Open Settings`, onPress: () => void Linking.openSettings() },
        ],
      );
      return;
    }
    const key = await getPublicKey({ environmentId, input: {} });
    if (key._tag === "Failure") {
      setError(failureMessage(key));
      return;
    }
    const device = await settlePromise(() =>
      registerServerPush({ environmentId, publicKey: key.value.publicKey }),
    );
    if (device._tag === "Failure") {
      const failure = squashAtomCommandFailure(device);
      const reason = failure instanceof Error ? failure.message : String(failure);
      setError(
        reason === "TIMEOUT"
          ? gt`The push app did not answer.`
          : gt`The push app could not register this phone: ${{ reason }}`,
      );
      return;
    }
    const saved = await subscribe({
      environmentId,
      input: serverPushSubscribeInput(device.value),
    });
    if (saved._tag === "Failure") {
      setError(failureMessage(saved));
      // An endpoint the server refused would never be pushed to.
      unregisterServerPush(environmentId);
      setLocal(null);
      return;
    }
    if (saved.value.renewToken !== undefined) {
      rememberServerPushRenewal({ environmentId, httpBaseUrl, renewToken: saved.value.renewToken });
    }
    setLocal(device.value);
  };

  // The server forgets the phone first: a failed unsubscribe leaves the switch on, since the
  // server would keep pushing to a registration dropped here.
  const turnOff = async () => {
    const endpoint = local?.endpoint;
    if (endpoint !== undefined) {
      const removed = await unsubscribe({ environmentId, input: { endpoint } });
      const failure = failureMessage(removed);
      if (failure !== null || removed._tag !== "Success") {
        setError(failure);
        return;
      }
    }
    unregisterServerPush(environmentId);
    setLocal(null);
  };

  const change = async (next: boolean) => {
    setBusy(true);
    setError(null);
    await (next ? turnOn() : turnOff());
    setBusy(false);
  };

  return (
    <SettingsSwitchRow
      icon="bell.badge"
      label={label}
      subtitle={
        (busy ? gt`Connecting…` : null) ??
        error ??
        query.error ??
        (lastFailed && ownSubscription?.lastError
          ? gt`Last push failed: ${{ reason: ownSubscription.lastError }}`
          : undefined)
      }
      disabled={busy || on === null}
      value={on === true}
      onValueChange={(next) => void change(next)}
    />
  );
}
