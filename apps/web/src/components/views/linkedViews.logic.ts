import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { LinkedView } from "@t3tools/contracts/settings";

export interface LinkedViewsServerConfig {
  readonly environment: { readonly label: string };
  readonly settings: { readonly linkedViews: ReadonlyArray<LinkedView> };
}

export interface ResolvedLinkedView {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly view: LinkedView;
  readonly label: string;
  readonly needsEnvironmentParam: boolean;
}

function orderedServerConfigs(
  serverConfigs: ReadonlyMap<EnvironmentId, LinkedViewsServerConfig>,
  primaryEnvironmentId: EnvironmentId | null,
): Array<readonly [EnvironmentId, LinkedViewsServerConfig]> {
  const entries = [...serverConfigs.entries()];
  if (primaryEnvironmentId === null) return entries;
  return entries.toSorted(([left], [right]) => {
    if (left === primaryEnvironmentId) return -1;
    if (right === primaryEnvironmentId) return 1;
    return 0;
  });
}

export function collectLinkedViews(
  serverConfigs: ReadonlyMap<EnvironmentId, LinkedViewsServerConfig>,
  primaryEnvironmentId: EnvironmentId | null,
): ReadonlyArray<ResolvedLinkedView> {
  const ordered = orderedServerConfigs(serverConfigs, primaryEnvironmentId);
  const idCounts = new Map<string, number>();
  const labelCounts = new Map<string, number>();
  for (const [, config] of ordered) {
    for (const view of config.settings.linkedViews) {
      idCounts.set(view.id, (idCounts.get(view.id) ?? 0) + 1);
      labelCounts.set(view.label, (labelCounts.get(view.label) ?? 0) + 1);
    }
  }
  const results: ResolvedLinkedView[] = [];
  for (const [environmentId, config] of ordered) {
    const environmentLabel = config.environment.label;
    for (const view of config.settings.linkedViews) {
      const duplicateId = (idCounts.get(view.id) ?? 0) > 1;
      const duplicateLabel = (labelCounts.get(view.label) ?? 0) > 1;
      results.push({
        environmentId,
        environmentLabel,
        view,
        label: duplicateLabel ? `${view.label} · ${environmentLabel}` : view.label,
        needsEnvironmentParam: duplicateId || environmentId !== primaryEnvironmentId,
      });
    }
  }
  return results;
}

export function findLinkedView(
  serverConfigs: ReadonlyMap<EnvironmentId, LinkedViewsServerConfig>,
  primaryEnvironmentId: EnvironmentId | null,
  viewId: string,
  requestedEnvironmentId?: EnvironmentId | null,
): { readonly environmentId: EnvironmentId; readonly view: LinkedView } | null {
  if (requestedEnvironmentId) {
    const config = serverConfigs.get(requestedEnvironmentId);
    const match = config?.settings.linkedViews.find((candidate) => candidate.id === viewId);
    if (match !== undefined) {
      return { environmentId: requestedEnvironmentId, view: match };
    }
  }
  for (const [environmentId, config] of orderedServerConfigs(serverConfigs, primaryEnvironmentId)) {
    const match = config.settings.linkedViews.find((candidate) => candidate.id === viewId);
    if (match !== undefined) {
      return { environmentId, view: match };
    }
  }
  return null;
}
