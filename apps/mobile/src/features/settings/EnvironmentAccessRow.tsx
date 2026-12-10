import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type AuthEnvironmentScope,
  AuthStandardClientScopes,
  type EnvironmentId,
} from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { useRepairEnvironmentAccess } from "../../state/accessRepair";
import { useMissingStandardScopes } from "../../state/session";

const THREAD_SCOPES: ReadonlyArray<AuthEnvironmentScope> = [
  AuthOrchestrationReadScope,
  AuthOrchestrationOperateScope,
];

/**
 * Where this app's session on a listed environment holds less than a standard client: says how
 * much, and pairs that entry again with a code from the environment. Nothing when it is full.
 */
export function EnvironmentAccessRow(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}) {
  const gt = useGT();
  const missing = useMissingStandardScopes(props.environmentId);
  const repair = useRepairEnvironmentAccess();
  const [pairing, setPairing] = useState(false);
  if (missing.length === 0) return null;
  const threadsOnly = AuthStandardClientScopes.every(
    (scope) => missing.includes(scope) || THREAD_SCOPES.includes(scope),
  );
  const run = async (pairingCode: string | null) => {
    setPairing(true);
    const outcome = await repair({ environmentId: props.environmentId, pairingCode, missing });
    setPairing(false);
    if (outcome.type === "paired") return;
    if (outcome.type === "needs_code" && pairingCode === null) return ask();
    Dialog.alert(
      outcome.type === "code_refused"
        ? gt`${{ label: props.label }} did not take that code`
        : outcome.type === "needs_code"
          ? gt`${{ environment: props.label }} needs a pairing code`
          : gt`Could not pair ${{ environment: props.label }} again`,
    );
  };
  const ask = () =>
    Dialog.prompt({
      title: gt`Get full access to ${{ environment: props.label }}`,
      message: gt`Create a pairing code on ${{ environment: props.label }}, in its Settings → Sharing & access or with \`t3 auth pairing create\`, and enter it here.`,
      placeholder: gt`Pairing code from ${{ label: props.label }}`,
      initialValue: "",
      confirmText: gt`Pair again`,
      onConfirm: (value) => {
        const code = value.trim();
        if (code !== "") void run(code);
      },
    });
  return (
    <View className="mb-3 overflow-hidden rounded-2xl">
      <ListActionRow
        icon="exclamationmark.shield"
        label={gt`Get access`}
        description={`${threadsOnly ? gt`Threads only` : gt`Limited access`} · ${
          AuthStandardClientScopes.length - missing.length
        } / ${AuthStandardClientScopes.length}`}
        loading={pairing}
        onPress={ask}
      />
    </View>
  );
}
