import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import { orderPinnedEnvironmentsFirst, type EnvironmentConnectionSummary } from "./presentation.ts";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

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
 * A thread list filter stores the values the user hid, so a host or project added later shows on
 * its own. `null` means it hides none of the listed values; an empty list means it hides them all.
 * A hidden value that matches nothing listed stays stored, so a host that returns comes back hidden.
 */
export type ShownValues<Value extends string> = ReadonlyArray<Value> | null;

/** The listed values a filter of hidden values shows, in list order. */
export function shownValues<Value extends string>(
  listed: ReadonlyArray<Value>,
  hidden: ReadonlyArray<string>,
): ShownValues<Value> {
  if (hidden.length === 0) return null;
  const hiddenSet = new Set(hidden);
  const shown = listed.filter((value) => !hiddenSet.has(value));
  return shown.length === listed.length ? null : shown;
}

export function toggleHiddenValue(
  hidden: ReadonlyArray<string>,
  value: string,
): ReadonlyArray<string> {
  return hidden.includes(value)
    ? hidden.filter((candidate) => candidate !== value)
    : [...hidden, value];
}

/** Shows only `value` among the listed ones; Only on the one value shown alone shows them all again. */
export function showOnlyValue(
  hidden: ReadonlyArray<string>,
  listed: ReadonlyArray<string>,
  value: string,
): ReadonlyArray<string> {
  const unlisted = hidden.filter((candidate) => !listed.includes(candidate));
  const shown = shownValues(listed, hidden);
  if (shown !== null && shown.length === 1 && shown[0] === value) return unlisted;
  return [...unlisted, ...listed.filter((candidate) => candidate !== value)];
}

/** The group's own switch: hides every listed value while all show, else shows them all. */
export function toggleAllHidden(
  hidden: ReadonlyArray<string>,
  listed: ReadonlyArray<string>,
): ReadonlyArray<string> {
  const unlisted = hidden.filter((candidate) => !listed.includes(candidate));
  return shownValues(listed, hidden) === null ? [...unlisted, ...listed] : unlisted;
}

/** The hosts a thread list shows, in the options' order, from the hosts the user hid. */
export function resolveHostFilter(
  hidden: ReadonlyArray<string>,
  options: ReadonlyArray<HostFilterOption>,
): ShownValues<EnvironmentId> {
  return shownValues(
    options.map((option) => option.environmentId),
    hidden,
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

export function hostFilterAdmits(
  shown: ShownValues<EnvironmentId>,
  environmentId: EnvironmentId,
): boolean {
  return shown === null || shown.includes(environmentId);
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
  readonly shown: ShownValues<EnvironmentId>;
  readonly migrated: ReadonlyArray<EnvironmentId> | null;
} {
  if (saved.toMigrate.length === 0) {
    return { shown: resolveHostFilter(saved.hidden, options), migrated: null };
  }
  const ids = options.map((option) => option.environmentId);
  return {
    shown: ids.length === 0 ? null : ids.filter((id) => saved.toMigrate.includes(id)),
    migrated: ids.length === 0 ? null : hiddenFromChosen(saved.toMigrate, ids),
  };
}

/** Whether a project with members on these hosts has any on a shown host. */
export function hostFilterShowsProject(
  memberEnvironmentIds: ReadonlyArray<EnvironmentId>,
  shown: ShownValues<EnvironmentId>,
): boolean {
  return shown === null || memberEnvironmentIds.some((id) => shown.includes(id));
}

export function isHostReachable(connectionState: EnvironmentConnectionPhase): boolean {
  return connectionState === "connected";
}

/**
 * Shown hosts whose threads this client cannot know right now, named only while no shown host
 * answers: then the list's emptiness is unknown, not a fact.
 */
export function unreachableShownHosts(
  shown: ShownValues<EnvironmentId>,
  options: ReadonlyArray<HostFilterOption>,
): ReadonlyArray<HostFilterOption> {
  if (shown === null) return [];
  const shownOptions = options.filter((option) => shown.includes(option.environmentId));
  return shownOptions.some((option) => isHostReachable(option.connectionState)) ? [] : shownOptions;
}
