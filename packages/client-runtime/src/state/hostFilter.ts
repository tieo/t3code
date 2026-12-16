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
 * The ids a list shows, in the listed order, from the ids the user hid; empty means every id.
 * Storing what is hidden lets an id added later appear on its own. A hidden id that matches no
 * listed one stays stored, so one that returns comes back hidden.
 */
function resolveHiddenFilter<Id extends string>(
  hidden: ReadonlyArray<string>,
  listed: ReadonlyArray<Id>,
): ReadonlyArray<Id> {
  if (hidden.length === 0) return [];
  const hiddenIds = new Set(hidden);
  const shown = listed.filter((id) => !hiddenIds.has(id));
  // Nothing hidden among the listed ids, or nothing left to show, both read as every id.
  return shown.length === listed.length || shown.length === 0 ? [] : shown;
}

/** The hidden ids that leave only `shown` of the listed ids; empty `shown` clears the filter. */
export function hideAllBut<Id extends string>(
  shown: ReadonlyArray<Id>,
  hidden: ReadonlyArray<string>,
  listed: ReadonlyArray<Id>,
): ReadonlyArray<string> {
  if (shown.length === 0) return [];
  const listedIds = new Set<string>(listed);
  const unlisted = hidden.filter((id) => !listedIds.has(id));
  const hiddenListed = listed.filter((id) => !shown.includes(id));
  return hiddenListed.length === 0 ? [] : [...unlisted, ...hiddenListed];
}

/** The hosts a thread list shows, from the hosts the user hid; empty means every host. */
export function resolveHostFilter(
  hidden: ReadonlyArray<string>,
  options: ReadonlyArray<HostFilterOption>,
): ReadonlyArray<EnvironmentId> {
  return resolveHiddenFilter(
    hidden,
    options.map((option) => option.environmentId),
  );
}

/** The hidden hosts that leave only `shown` of the listed hosts; empty `shown` clears the filter. */
export function hideHostsBut(
  shown: ReadonlyArray<EnvironmentId>,
  hidden: ReadonlyArray<string>,
  options: ReadonlyArray<HostFilterOption>,
): ReadonlyArray<string> {
  return hideAllBut(
    shown,
    hidden,
    options.map((option) => option.environmentId),
  );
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
 * A saved filter as every client reads it: the hidden ids, or a choice of ids to show saved before
 * hidden ids were kept. `migrated` is the hidden list that choice becomes once the listed ids have
 * loaded; the client saves it and clears the old choice.
 */
export function savedHiddenFilter<Id extends string>(
  saved: { readonly hidden: ReadonlyArray<string>; readonly toMigrate: ReadonlyArray<string> },
  listed: ReadonlyArray<Id>,
): { readonly shown: ReadonlyArray<Id>; readonly migrated: ReadonlyArray<Id> | null } {
  if (saved.toMigrate.length === 0) {
    return { shown: resolveHiddenFilter(saved.hidden, listed), migrated: null };
  }
  return {
    shown: listed.filter((id) => saved.toMigrate.includes(id)),
    migrated: listed.length === 0 ? null : hiddenFromChosen(saved.toMigrate, listed),
  };
}

/** A saved host filter against the listed hosts; see `savedHiddenFilter`. */
export function savedHostFilter(
  saved: { readonly hidden: ReadonlyArray<string>; readonly toMigrate: ReadonlyArray<string> },
  options: ReadonlyArray<HostFilterOption>,
): {
  readonly shown: ReadonlyArray<EnvironmentId>;
  readonly migrated: ReadonlyArray<EnvironmentId> | null;
} {
  return savedHiddenFilter(
    saved,
    options.map((option) => option.environmentId),
  );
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
