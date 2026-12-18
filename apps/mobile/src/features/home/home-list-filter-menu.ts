import {
  showOnlyValue,
  shownValues,
  toggleHiddenValue,
} from "@t3tools/client-runtime/state/host-filter";
import type { EnvironmentId, EnvironmentMachineKind } from "@t3tools/contracts";

import { mSource, msg } from "gt-react-native";

import type { ENVIRONMENT_MACHINE_SYMBOLS } from "../../components/EnvironmentMachineSymbol";
import type { AppBarMenuItem } from "../../components/ui/AppBar.types";
import type { MessageResolver } from "../../i18n/messages";
import type { WorkspaceEnvironment } from "../../state/workspaceModel";

export interface HomeListFilterMenuEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly icon?: (typeof ENVIRONMENT_MACHINE_SYMBOLS)[EnvironmentMachineKind];
}

export interface HomeListFilterMenuProject {
  readonly key: string;
  readonly label: string;
}

/** The group's "all" row: shows every listed value and leaves the hidden values of unlisted ones. */
export function showAllValues(
  hidden: ReadonlyArray<string>,
  listed: ReadonlyArray<string>,
): ReadonlyArray<string> {
  return hidden.filter((value) => !listed.includes(value));
}

/** The one listed value shown alone, or null while none or several show. */
export function onlyShownValue(
  hidden: ReadonlyArray<string>,
  listed: ReadonlyArray<string>,
): string | null {
  const shown = shownValues(listed, hidden);
  return shown !== null && shown.length === 1 ? shown[0]! : null;
}

interface FilterGroup {
  readonly id: string;
  readonly title: string;
  readonly allTitle: string;
  readonly allSubtitle?: string;
  readonly values: ReadonlyArray<{
    readonly value: string;
    readonly title: string;
    readonly icon?: string;
  }>;
  readonly hidden: ReadonlyArray<string>;
  readonly onHiddenChange: (hidden: ReadonlyArray<string>) => void;
}

function filterGroupItems(group: FilterGroup, onlyTitle: string): AppBarMenuItem {
  const listed = group.values.map((entry) => entry.value);
  const onlyShown = onlyShownValue(group.hidden, listed);
  return {
    id: group.id,
    title: group.title,
    items: [
      {
        id: `${group.id}:all`,
        title: group.allTitle,
        ...(group.allSubtitle === undefined ? {} : { subtitle: group.allSubtitle }),
        selected: shownValues(listed, group.hidden) === null,
        keepOpen: true,
        onPress: () => group.onHiddenChange(showAllValues(group.hidden, listed)),
      },
      ...group.values.map((entry) => ({
        id: `${group.id}:${entry.value}`,
        title: entry.title,
        ...(entry.icon === undefined ? {} : { icon: entry.icon }),
        selected: !group.hidden.includes(entry.value),
        keepOpen: true,
        onPress: () => group.onHiddenChange(toggleHiddenValue(group.hidden, entry.value)),
      })),
      {
        id: `${group.id}:only`,
        title: onlyTitle,
        items: group.values.map((entry) => ({
          id: `${group.id}:only:${entry.value}`,
          title: entry.title,
          selected: onlyShown === entry.value,
          onPress: () => group.onHiddenChange(showOnlyValue(group.hidden, listed, entry.value)),
        })),
      },
    ],
  };
}

export function buildHomeListFilterMenuItems(
  props: {
    readonly environments: ReadonlyArray<HomeListFilterMenuEnvironment>;
    readonly projects: ReadonlyArray<HomeListFilterMenuProject>;
    /** Hosts and projects the user hid; every other listed value shows. */
    readonly hiddenEnvironmentIds: ReadonlyArray<string>;
    readonly hiddenProjectKeys: ReadonlyArray<string>;
    readonly onHiddenEnvironmentsChange: (hidden: ReadonlyArray<string>) => void;
    readonly onHiddenProjectsChange: (hidden: ReadonlyArray<string>) => void;
    readonly onSelectThreads?: () => void;
  },
  resolve: MessageResolver = mSource,
): AppBarMenuItem[] {
  const onlyTitle = resolve(msg("Show only"));
  const items: AppBarMenuItem[] = [
    ...(props.onSelectThreads
      ? [
          {
            id: "select-threads",
            title: resolve(msg("Select threads")),
            icon: "checkmark.circle",
            onPress: props.onSelectThreads,
          },
        ]
      : []),
    filterGroupItems(
      {
        id: "environment",
        title: resolve(msg({ context: "filter menu heading" })`Environment`),
        allTitle: resolve(msg("All environments")),
        allSubtitle: resolve(msg("Show threads from every environment")),
        values: props.environments.map((environment) => ({
          value: environment.environmentId,
          title: environment.label,
          ...(environment.icon === undefined ? {} : { icon: environment.icon }),
        })),
        hidden: props.hiddenEnvironmentIds,
        onHiddenChange: props.onHiddenEnvironmentsChange,
      },
      onlyTitle,
    ),
  ];

  if (props.projects.length > 0) {
    items.push(
      filterGroupItems(
        {
          id: "project",
          title: resolve(msg({ context: "filter menu heading" })`Project`),
          allTitle: resolve(msg("All projects")),
          values: props.projects.map((project) => ({ value: project.key, title: project.label })),
          hidden: props.hiddenProjectKeys,
          onHiddenChange: props.onHiddenProjectsChange,
        },
        onlyTitle,
      ),
    );
  }

  return items;
}
