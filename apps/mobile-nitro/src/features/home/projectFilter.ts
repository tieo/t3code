import { hiddenFromChosen, shownValues } from "@t3tools/client-runtime/state/host-filter";
import {
  pickableProjectGroups,
  resolveScratchProjectScopeKey,
} from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";

import {
  findHomeProjectScope,
  type HomeProjectScope,
} from "@t3tools/client-runtime/state/home-project-scopes";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import type { SidebarProjectGroupingMode } from "@t3tools/contracts/settings";

/**
 * Stored as the hidden projects, so a project added later shows; one hidden but not listed stays
 * stored. `migrated` is the hidden keys a single saved project becomes once projects have loaded.
 */
export function resolveHomeProjectFilter(input: {
  readonly scopes: ReadonlyArray<HomeProjectScope>;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly projectGroupingMode: SidebarProjectGroupingMode;
  readonly hidden: ReadonlyArray<string>;
  readonly toMigrate: string | null;
}) {
  const pickable = pickableProjectGroups(input.scopes);
  const listedKeys = pickable.map((scope) => scope.key);
  let hiddenKeys: ReadonlyArray<string> = input.hidden;
  let migrated: ReadonlyArray<string> | null = null;
  if (input.toMigrate !== null) {
    if (listedKeys.length === 0) {
      hiddenKeys = [];
    } else {
      const resolved = resolveScratchProjectScopeKey(input.toMigrate, input.projects, {
        sidebarProjectGroupingMode: input.projectGroupingMode,
        sidebarProjectGroupingOverrides: {},
      });
      const chosen = findHomeProjectScope(pickable, resolved)?.key;
      // A saved project that is archived or gone shows every project, as it did before.
      hiddenKeys = hiddenFromChosen(chosen === undefined ? [] : [chosen], listedKeys);
      migrated = hiddenKeys;
    }
  }
  const shownKeys = shownValues(listedKeys, hiddenKeys);
  const shownScopes =
    shownKeys === null ? null : pickable.filter((scope) => shownKeys.includes(scope.key));
  // An archived project is never offered, so it is never hidden: only a hidden group leaves.
  const projectRefs: ReadonlyArray<ScopedProjectRef> | null =
    shownKeys === null
      ? null
      : input.scopes
          .filter((scope) => !hiddenKeys.includes(scope.key))
          .flatMap((scope) => scope.projectRefs);
  return { hiddenKeys, shownScopes, projectRefs, migrated };
}

/** A saved single project becomes the one to migrate only while no hidden projects were saved. */
export function savedProjectFilter(
  saved:
    | {
        readonly projectKey: string | null;
        readonly hiddenProjectKeys?: ReadonlyArray<string> | undefined;
      }
    | undefined,
) {
  return {
    hidden: saved?.hiddenProjectKeys ?? [],
    toMigrate: saved?.hiddenProjectKeys === undefined ? (saved?.projectKey ?? null) : null,
  };
}
