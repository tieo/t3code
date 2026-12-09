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
import { useSavedEnvironmentLabels } from "../../state/use-remote-environment-registry";
import { requestAgentNotificationPermission } from "../agent-awareness/notificationPermissions";
import {
  currentServerPushEndpoint,
  registerServerPush,
  serverPushDeviceLabel,
  serverPushOn,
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
  const labels = useSavedEnvironmentLabels();
  const [support] = useState(serverPushSupport);
  if (support === "unsupported" || labels.size === 0) return null;
  return (
    <SettingsSection title={gt`Push from your servers`}>
      {support === "no-distributor" ? (
        <SettingsRow
          icon="arrow.down.circle"
          label={gt`Install ntfy to get alerts`}
          onPress={() => void Linking.openURL(NTFY_URL)}
        />
      ) : (
        [...labels].map(([environmentId, label]) => (
          <ServerPushRow key={environmentId} environmentId={environmentId} label={label} />
        ))
      )}
    </SettingsSection>
  );
}

function ServerPushRow(props: { readonly environmentId: EnvironmentId; readonly label: string }) {
  const config = useAtomValue(serverEnvironment.configValueAtom(props.environmentId));
  const canSubscribe = useAtomValue(
    serverEnvironment.webPushSubscribe.permissionAtom(props.environmentId),
  );
  return config?.environment.capabilities.webPush === true && canSubscribe ? (
    <ServerPushControl {...props} />
  ) : null;
}

function ServerPushControl({
  environmentId,
  label,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}) {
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
      input: {
        ...device.value,
        label: serverPushDeviceLabel(),
        kinds: ownSubscription?.kinds ?? ["input", "completion"],
      },
    });
    if (saved._tag === "Failure") {
      setError(failureMessage(saved));
      // An endpoint the server refused would never be pushed to.
      unregisterServerPush(environmentId);
      setLocal(null);
      return;
    }
    setLocal(device.value);
  };

  const turnOff = async () => {
    const endpoint = local?.endpoint;
    unregisterServerPush(environmentId);
    setLocal(null);
    if (endpoint !== undefined) {
      const removed = await unsubscribe({ environmentId, input: { endpoint } });
      setError(failureMessage(removed));
    }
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
