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
 * The hosts a thread list shows, in the options' order, from the hosts the user hid; empty means
 * every host. Storing what is hidden lets a host added later appear on its own. A hidden id that
 * matches no listed host stays stored, so a host that returns comes back hidden.
 */
export function resolveHostFilter(
  hidden: ReadonlyArray<string>,
  options: ReadonlyArray<HostFilterOption>,
): ReadonlyArray<EnvironmentId> {
  if (hidden.length === 0) return [];
  const hiddenIds = new Set(hidden);
  const shown = options.filter((option) => !hiddenIds.has(option.environmentId));
  // Nothing hidden among the listed hosts, or nothing left to show, both read as every host.
  return shown.length === options.length || shown.length === 0
    ? []
    : shown.map((option) => option.environmentId);
}

/** The hidden hosts that leave only `shown` of the listed hosts; empty `shown` clears the filter. */
export function hideHostsBut(
  shown: ReadonlyArray<EnvironmentId>,
  hidden: ReadonlyArray<string>,
  options: ReadonlyArray<HostFilterOption>,
): ReadonlyArray<string> {
  if (shown.length === 0) return [];
  const listed = new Set<string>(options.map((option) => option.environmentId));
  const unlisted = hidden.filter((id) => !listed.has(id));
  const hiddenListed = options
    .filter((option) => !shown.includes(option.environmentId))
    .map((option) => option.environmentId);
  return hiddenListed.length === 0 ? [] : [...unlisted, ...hiddenListed];
}

/** A filter saved as the hosts to show, turned into the hosts to hide among those known now. */
export function hiddenFromChosen<Id extends string>(
  chosen: ReadonlyArray<string>,
  knownIds: ReadonlyArray<Id>,
): ReadonlyArray<Id> {
  if (chosen.length === 0) return [];
  return knownIds.filter((id) => !chosen.includes(id));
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

/**
 * A saved host filter as every client reads it: the hidden hosts, or a choice of hosts to show
 * saved before hidden hosts were kept. `migrated` is the hidden list that choice becomes once the
 * hosts have loaded; the client saves it and clears the old choice.
 */
export function savedHostFilter(
  saved: { readonly hidden: ReadonlyArray<string>; readonly toMigrate: ReadonlyArray<string> },
  options: ReadonlyArray<HostFilterOption>,
): {
  readonly shown: ReadonlyArray<EnvironmentId>;
  readonly migrated: ReadonlyArray<EnvironmentId> | null;
} {
  if (saved.toMigrate.length === 0) {
    return { shown: resolveHostFilter(saved.hidden, options), migrated: null };
  }
  const ids = options.map((option) => option.environmentId);
  return {
    shown: ids.filter((id) => saved.toMigrate.includes(id)),
    migrated: ids.length === 0 ? null : hiddenFromChosen(saved.toMigrate, ids),
  };
}

/** Whether a project with members on these hosts has any on a shown host. */
export function hostFilterShowsProject(
  memberEnvironmentIds: ReadonlyArray<EnvironmentId>,
  shown: ReadonlyArray<EnvironmentId>,
): boolean {
  return shown.length === 0 || memberEnvironmentIds.some((id) => shown.includes(id));
}

export function isHostReachable(connectionState: EnvironmentConnectionPhase): boolean {
  return connectionState === "connected";
}

/**
 * Shown hosts whose thread list this client cannot know right now: with a filter, every host it
 * shows (an empty list there needs explaining); without one, every host whose last known threads
 * are listed as if current. A host the filter hides has nothing listed to explain.
 */
export function unreachableShownHosts(
  chosen: ReadonlyArray<EnvironmentId>,
  options: ReadonlyArray<HostFilterOption>,
  hostsWithListedThreads: ReadonlySet<EnvironmentId>,
): ReadonlyArray<HostFilterOption> {
  return options.filter(
    (option) =>
      !isHostReachable(option.connectionState) &&
      (chosen.length > 0
        ? chosen.includes(option.environmentId)
        : hostsWithListedThreads.has(option.environmentId)),
  );
}
