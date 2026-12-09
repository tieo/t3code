import type { EnvironmentId } from "@t3tools/contracts";

import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import { orderPinnedEnvironmentsFirst, type EnvironmentConnectionSummary } from "./presentation.ts";

/** A host a thread list can be narrowed to. Every client's host filter offers these. */
export interface HostFilterOption {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly connectionState: EnvironmentConnectionPhase;
  readonly isPinned: boolean;
}

const labelCollator = new Intl.Collator(undefined, { sensitivity: "base", numeric: true });

/** Enabled hosts by label, pinned first. An unreachable host stays listed so it can be chosen. */
export function hostFilterOptions(
  environments: ReadonlyArray<EnvironmentConnectionSummary>,
): ReadonlyArray<HostFilterOption> {
  return orderPinnedEnvironmentsFirst(
    environments
      .filter((environment) => environment.isEnabled)
      .map((environment): HostFilterOption => ({
        environmentId: environment.environmentId,
        label: environment.environmentLabel,
        connectionState: environment.connectionState,
        isPinned: environment.isPinned,
      }))
      .sort((left, right) => labelCollator.compare(left.label, right.label)),
    (option) => option.isPinned,
  );
}

/**
 * The chosen hosts that still exist, in the options' order; empty means every host. The stored
 * choice is left alone, so a host that returns comes back chosen.
 */
export function resolveHostFilter(
  chosen: ReadonlyArray<string>,
  options: ReadonlyArray<HostFilterOption>,
): ReadonlyArray<EnvironmentId> {
  if (chosen.length === 0) return [];
  const chosenIds = new Set(chosen);
  return options
    .filter((option) => chosenIds.has(option.environmentId))
    .map((option) => option.environmentId);
}

export function toggleHostFilter(
  chosen: ReadonlyArray<EnvironmentId>,
  environmentId: EnvironmentId,
): ReadonlyArray<EnvironmentId> {
  return chosen.includes(environmentId)
    ? chosen.filter((candidate) => candidate !== environmentId)
    : [...chosen, environmentId];
}

export function hostFilterAdmits(
  chosen: ReadonlyArray<EnvironmentId>,
  environmentId: EnvironmentId,
): boolean {
  return chosen.length === 0 || chosen.includes(environmentId);
}

export function isHostReachable(connectionState: EnvironmentConnectionPhase): boolean {
  return connectionState === "connected";
}

/** Chosen hosts whose thread list this client cannot know right now. */
export function unreachableChosenHosts(
  chosen: ReadonlyArray<EnvironmentId>,
  options: ReadonlyArray<HostFilterOption>,
): ReadonlyArray<HostFilterOption> {
  return options.filter(
    (option) => chosen.includes(option.environmentId) && !isHostReachable(option.connectionState),
  );
}
