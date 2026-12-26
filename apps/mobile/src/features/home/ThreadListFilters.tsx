import { useGT } from "gt-react-native";
import { Pressable, ScrollView } from "react-native";
import { SymbolView } from "../../components/ui/AppSymbol";
import { Chip } from "../../components/ui/Chip";
import { ListFilterMenu } from "../layout/workspace/ListFilterMenu";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import type {
  HomeListFilterMenuEnvironment,
  HomeListFilterMenuProject,
} from "./home-list-filter-menu";
import { plural, part } from "gt-react-native";
import {
  showOnlyValue,
  shownValues,
  toggleHiddenValue,
} from "@t3tools/client-runtime/state/host-filter";
import { onlyShownValue, showAllValues } from "./home-list-filter-menu";

const ONLY_PREFIX = "only:";

/** The menu's rows for one filter group; a value's id is its JSON, so no value reads as "all". */
function groupActions(input: {
  readonly allTitle: string;
  readonly onlyTitle: string;
  readonly values: ReadonlyArray<{
    readonly value: string;
    readonly title: string;
    readonly image?: string | undefined;
  }>;
  readonly hidden: ReadonlyArray<string>;
}) {
  const listed = input.values.map((entry) => entry.value);
  const onlyShown = onlyShownValue(input.hidden, listed);
  return [
    {
      id: "all",
      title: input.allTitle,
      state: shownValues(listed, input.hidden) === null ? ("on" as const) : ("off" as const),
    },
    ...input.values.map((entry) => ({
      id: JSON.stringify(entry.value),
      title: entry.title,
      ...(entry.image === undefined ? {} : { image: entry.image }),
      state: input.hidden.includes(entry.value) ? ("off" as const) : ("on" as const),
    })),
    {
      id: "only",
      title: input.onlyTitle,
      subactions: input.values.map((entry) => ({
        id: `${ONLY_PREFIX}${JSON.stringify(entry.value)}`,
        title: entry.title,
        state: onlyShown === entry.value ? ("on" as const) : ("off" as const),
      })),
    },
  ];
}

/** What a tapped action of `groupActions` does to the group's hidden values, or null for none. */
function applyGroupAction(
  id: string,
  hidden: ReadonlyArray<string>,
  listed: ReadonlyArray<string>,
): ReadonlyArray<string> | null {
  if (id === "all") return showAllValues(hidden, listed);
  const only = id.startsWith(ONLY_PREFIX);
  const value = listed.find(
    (candidate) => JSON.stringify(candidate) === (only ? id.slice(ONLY_PREFIX.length) : id),
  );
  if (value === undefined) return null;
  return only ? showOnlyValue(hidden, listed, value) : toggleHiddenValue(hidden, value);
}

export function ThreadListFilters(props: {
  readonly environments: ReadonlyArray<HomeListFilterMenuEnvironment>;
  readonly projects: ReadonlyArray<HomeListFilterMenuProject>;
  /** Hosts and projects the user hid; every other listed value shows. */
  readonly hiddenEnvironmentIds: ReadonlyArray<string>;
  readonly hiddenProjectKeys: ReadonlyArray<string>;
  readonly onHiddenEnvironmentsChange: (hidden: ReadonlyArray<string>) => void;
  readonly onHiddenProjectsChange: (hidden: ReadonlyArray<string>) => void;
  readonly onResetFilters: () => void;
  readonly selectionActive?: boolean;
  readonly onToggleSelectionMode?: () => void;
  /** List padding the scroller bleeds through so pills start where row content does. */
  readonly gutter: number;
}) {
  const gt = useGT();
  const { themeAppearance } = useAppearancePreferences();
  const environmentIds = props.environments.map((environment) => environment.environmentId);
  const projectKeys = props.projects.map((project) => project.key);
  const shownEnvironmentIds = shownValues(environmentIds, props.hiddenEnvironmentIds);
  const shownProjectKeys = shownValues(projectKeys, props.hiddenProjectKeys);
  const shownEnvironments = props.environments.filter(
    (environment) => shownEnvironmentIds?.includes(environment.environmentId) ?? true,
  );
  const shownProjects = props.projects.filter(
    (project) => shownProjectKeys?.includes(project.key) ?? true,
  );
  const onlyTitle = gt`Show only`;
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      style={{ marginHorizontal: -props.gutter, overflow: "visible" }}
      contentContainerStyle={{ paddingHorizontal: 20, paddingTop: 2, paddingBottom: 10, gap: 8 }}
    >
      <ListFilterMenu
        label={
          shownEnvironmentIds === null
            ? gt`All environments`
            : shownEnvironments.length === 0
              ? gt`No environments`
              : shownEnvironments.map((environment) => environment.label).join(", ")
        }
        selectionIcon={
          shownEnvironmentIds !== null && shownEnvironments.length === 1
            ? shownEnvironments[0]?.icon
            : undefined
        }
        accessibilityLabel={gt`Filter threads by environment`}
        active={shownEnvironmentIds !== null}
        actions={groupActions({
          allTitle: gt`All environments`,
          onlyTitle,
          values: props.environments.map((environment) => ({
            value: environment.environmentId,
            title: environment.label,
            image: environment.icon,
          })),
          hidden: props.hiddenEnvironmentIds,
        })}
        onSelect={(id) => {
          const next = applyGroupAction(id, props.hiddenEnvironmentIds, environmentIds);
          if (next !== null) props.onHiddenEnvironmentsChange(next);
        }}
      />
      <ListFilterMenu
        label={
          shownProjectKeys === null
            ? gt`All projects`
            : shownProjects.length === 0
              ? gt`No projects`
              : shownProjects.length === 1
                ? shownProjects[0]!.label
                : gt`${plural(
                    { count: shownProjects.length },
                    {
                      one: part`${{ count: shownProjects.length }} project`,
                      other: part`${{ count: shownProjects.length }} projects`,
                    },
                  )}`
        }
        accessibilityLabel={gt`Filter threads by project`}
        active={shownProjectKeys !== null}
        actions={groupActions({
          allTitle: gt`All projects`,
          onlyTitle,
          values: props.projects.map((project) => ({ value: project.key, title: project.label })),
          hidden: props.hiddenProjectKeys,
        })}
        onSelect={(id) => {
          const next = applyGroupAction(id, props.hiddenProjectKeys, projectKeys);
          if (next !== null) props.onHiddenProjectsChange(next);
        }}
      />
      {shownEnvironmentIds !== null || shownProjectKeys !== null ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Reset thread filters`}
          className="h-8 w-8 items-center justify-center"
          onPress={props.onResetFilters}
        >
          <SymbolView name="xmark.circle.fill" size={18} tintColorClassName="accent-icon-muted" />
        </Pressable>
      ) : null}
      {props.onToggleSelectionMode ? (
        <Chip
          label={gt({ context: "verb, enters multi-select mode for threads" })`Select`}
          accessibilityLabel={props.selectionActive ? gt`Cancel selection` : gt`Select threads`}
          icon="checkmark.circle"
          selected={props.selectionActive}
          glass
          colorScheme={themeAppearance}
          onPress={props.onToggleSelectionMode}
        />
      ) : null}
    </ScrollView>
  );
}
