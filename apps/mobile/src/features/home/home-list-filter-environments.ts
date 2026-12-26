import { hostFilterOptions } from "@t3tools/client-runtime/state/host-filter";

import { ENVIRONMENT_MACHINE_SYMBOLS } from "../../components/EnvironmentMachineSymbol";
import type { WorkspaceEnvironment } from "../../state/workspaceModel";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";

export function homeListFilterEnvironments(
  environments: ReadonlyArray<WorkspaceEnvironment>,
  machineByEnvironmentId: ReadonlyMap<EnvironmentId, EnvironmentMachineKind>,
) {
  return hostFilterOptions(environments).map((option) => ({
    ...option,
    icon: ENVIRONMENT_MACHINE_SYMBOLS[machineByEnvironmentId.get(option.environmentId) ?? "server"],
  }));
}
