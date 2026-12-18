import { hostFilterOptions } from "@t3tools/client-runtime/state/host-filter";
import type { EnvironmentId, EnvironmentMachineKind } from "@t3tools/contracts";

import { ENVIRONMENT_MACHINE_SYMBOLS } from "../../components/EnvironmentMachineSymbol";
import type { WorkspaceEnvironment } from "../../state/workspaceModel";

export function homeListFilterEnvironments(
  environments: ReadonlyArray<WorkspaceEnvironment>,
  machineByEnvironmentId: ReadonlyMap<EnvironmentId, EnvironmentMachineKind>,
) {
  return hostFilterOptions(environments).map((option) => ({
    ...option,
    icon: ENVIRONMENT_MACHINE_SYMBOLS[machineByEnvironmentId.get(option.environmentId) ?? "server"],
  }));
}
