import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { ListActionRow } from "../../components/ui/ListActionRow";
import { askForEnvironmentAccess } from "../../state/accessRepair";
import { useMissingStandardScopes } from "../../state/session";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type AuthEnvironmentScope,
  AuthStandardClientScopes,
} from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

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
  const [pairing, setPairing] = useState(false);
  if (missing.length === 0) return null;
  const threadsOnly = AuthStandardClientScopes.every(
    (scope) => missing.includes(scope) || THREAD_SCOPES.includes(scope),
  );
  return (
    <View className="mb-3 overflow-hidden rounded-2xl">
      <ListActionRow
        icon="exclamationmark.shield"
        label={gt`Get access`}
        description={`${threadsOnly ? gt`Threads only` : gt`Limited access`} · ${
          AuthStandardClientScopes.length - missing.length
        } / ${AuthStandardClientScopes.length}`}
        loading={pairing}
        onPress={() =>
          askForEnvironmentAccess({
            environmentId: props.environmentId,
            label: props.label,
            onBusy: setPairing,
          })
        }
      />
    </View>
  );
}
