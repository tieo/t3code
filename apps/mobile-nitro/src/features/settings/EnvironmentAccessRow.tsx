import { msg } from "gt-i18n";
import { useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { repairAccess } from "../../state/accessRepair.ts";
import { useMissingStandardScopes } from "../../state/server.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { alert, prompt } from "../../ui/uikit.ts";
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
  const m = useMessages();
  const missing = useMissingStandardScopes(props.environmentId);
  const [pairing, setPairing] = useState(false);
  if (missing.length === 0) return null;
  const threadsOnly = AuthStandardClientScopes.every(
    (scope) => missing.includes(scope) || THREAD_SCOPES.includes(scope),
  );
  const run = async () => {
    const value = await prompt({
      title: m(msg`Get full access to ${{ environment: props.label }}`),
      initialValue: "",
      confirmText: m(msg("Pair again")),
    });
    const code = value?.trim() ?? "";
    if (code === "") return;
    setPairing(true);
    const outcome = await repairAccess({
      environmentId: props.environmentId,
      pairingCode: code,
      missing,
    });
    setPairing(false);
    if (outcome.type === "paired") return;
    alert(
      outcome.type === "code_refused"
        ? m(msg`${{ label: props.label }} did not take that code`)
        : m(msg`Could not pair ${{ environment: props.label }} again`),
      "",
    );
  };
  return (
    <GroupedSection>
      <GroupedRow
        icon="exclamationmark.shield"
        title={m(msg("Get access"))}
        subtitle={`${threadsOnly ? m(msg("Threads only")) : m(msg("Limited access"))} · ${
          AuthStandardClientScopes.length - missing.length
        } / ${AuthStandardClientScopes.length}`}
        chevron
        disabled={pairing}
        onPress={() => void run()}
      />
    </GroupedSection>
  );
}
