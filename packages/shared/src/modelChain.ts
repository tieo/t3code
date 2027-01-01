import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ModelChainEntry,
  ServerSettings,
  ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";

type ProviderInstances = ServerSettings["providerInstances"];

/** A built-in driver's default instance is named after the driver and may have no entry. */
function instanceDriver(
  instances: ProviderInstances,
  instanceId: ModelSelection["instanceId"],
): ProviderDriverKind {
  return instances[instanceId]?.driver ?? ProviderDriverKind.make(instanceId);
}

/** The entry for a selection: its driver's model in its seat's group, not pinned to the seat. */
function modelChainEntryOf(
  selection: ModelSelection,
  instances: ProviderInstances,
): ModelChainEntry {
  const seatGroup = instances[selection.instanceId]?.seatGroup;
  return {
    driver: instanceDriver(instances, selection.instanceId),
    model: selection.model,
    ...(selection.options === undefined ? {} : { options: selection.options }),
    ...(seatGroup === undefined ? {} : { seatGroup }),
  };
}

/** The same entry: one driver's model in one group, on one pinned seat or none. */
export const sameModelChainEntry = (a: ModelChainEntry, b: ModelChainEntry) =>
  a.driver === b.driver &&
  a.model === b.model &&
  a.seatGroup === b.seatGroup &&
  a.instanceId === b.instanceId;

/** The chain without repeats of an earlier entry. */
export function dedupeModelChain(
  order: ReadonlyArray<ModelChainEntry>,
): ReadonlyArray<ModelChainEntry> {
  return order.filter(
    (entry, index) => order.findIndex((other) => sameModelChainEntry(entry, other)) === index,
  );
}

/** Whether `entry` names `driver`'s `model`, on any seat. */
export const chainEntryNamesModel = (
  entry: Pick<ModelChainEntry, "driver" | "model">,
  driver: string,
  model: string,
) => entry.driver === driver && entry.model === model;

/**
 * Whether a seat of `group` may serve `entry`: its pinned seat, or any seat of its driver in its
 * group. An entry without a group serves seats without one, and any group's where none has one.
 */
export function chainEntryServedBy(
  entry: ModelChainEntry,
  seat: { readonly instanceId: string; readonly driver: string },
  seatGroup: string | undefined,
): boolean {
  if (entry.instanceId !== undefined) return entry.instanceId === seat.instanceId;
  return seat.driver === entry.driver && (entry.seatGroup ?? seatGroup) === seatGroup;
}

/**
 * Why an explicit reconfigure must be refused, or null when it may proceed: the target seat
 * is in another seat group than the thread's current seat (ungrouped is its own group), or
 * the target seat does not offer the picked model. An empty model list passes the model rule.
 */
export function configureSeatRefusal(input: {
  readonly fromInstanceId: string;
  readonly toInstanceId: string;
  readonly toModel: string;
  readonly seatGroupOf: (instanceId: string) => string | undefined;
  readonly targetModels?:
    | ReadonlyArray<{
        readonly slug: string;
        readonly aliases?: ReadonlyArray<string> | undefined;
      }>
    | undefined;
}): string | null {
  const fromGroup = input.seatGroupOf(input.fromInstanceId);
  const toGroup = input.seatGroupOf(input.toInstanceId);
  if (fromGroup !== toGroup) {
    return (
      `Refusing to move this thread from seat ${input.fromInstanceId} (${fromGroup ?? "ungrouped"}) ` +
      `to seat ${input.toInstanceId} (${toGroup ?? "ungrouped"}): a thread keeps its seat group. ` +
      "Configure a seat in its own group instead."
    );
  }
  const models = input.targetModels;
  if (
    models !== undefined &&
    models.length > 0 &&
    !models.some((model) => model.slug === input.toModel || model.aliases?.includes(input.toModel))
  ) {
    return `Refusing model ${input.toModel} on seat ${input.toInstanceId}: that seat does not offer it.`;
  }
  return null;
}

/**
 * A concrete seat for code that reads one selection: the pinned seat, else the seat the user
 * chose while it still serves the entry, else the first enabled seat of the entry's driver in its
 * group, else the driver's default instance.
 */
function modelChainEntrySelection(
  entry: ModelChainEntry | undefined,
  instances: ProviderInstances,
  chosen: ModelSelection | null,
): ModelSelection | null {
  if (entry === undefined) return null;
  const chosenInstance = chosen === null ? undefined : instances[chosen.instanceId];
  const keepsChosen =
    chosen !== null &&
    chosen.model === entry.model &&
    chosenInstance?.enabled !== false &&
    chainEntryServedBy(
      entry,
      { instanceId: chosen.instanceId, driver: instanceDriver(instances, chosen.instanceId) },
      chosenInstance?.seatGroup,
    );
  const instanceId =
    entry.instanceId ??
    (keepsChosen && chosen !== null ? chosen.instanceId : undefined) ??
    Object.entries(instances).find(
      ([instanceId, instance]) =>
        instance.enabled !== false &&
        chainEntryServedBy(entry, { instanceId, driver: instance.driver }, instance.seatGroup),
    )?.[0] ??
    entry.driver;
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    model: entry.model,
    ...(entry.options === undefined ? {} : { options: entry.options }),
  };
}

/** `defaultModelSelection` and `fallbackModelSelection` mirror the chain's first two entries. */
function withMirrors(settings: ServerSettings, chain: ReadonlyArray<ModelChainEntry>) {
  return {
    ...settings,
    modelChain: chain,
    modelChainMigrated: true,
    defaultModelSelection: modelChainEntrySelection(
      chain[0],
      settings.providerInstances,
      settings.defaultModelSelection,
    ),
    fallbackModelSelection: modelChainEntrySelection(
      chain[1],
      settings.providerInstances,
      settings.fallbackModelSelection,
    ),
  };
}

/** Builds the chain from the default and fallback models once, for settings saved before it. */
export function migrateModelChain(settings: ServerSettings): ServerSettings {
  if (settings.modelChainMigrated) return settings;
  return {
    ...settings,
    modelChain:
      settings.modelChain.length > 0
        ? settings.modelChain
        : dedupeModelChain(
            [settings.defaultModelSelection, settings.fallbackModelSelection].flatMap((selection) =>
              selection === null ? [] : [modelChainEntryOf(selection, settings.providerInstances)],
            ),
          ),
    modelChainMigrated: true,
  };
}

/**
 * Keeps the chain and its mirrors in step after a patch. A new chain or a change of seats sets
 * the mirrors. An older client that writes the default model puts it on top and pushes the old
 * first entry down, one that writes a fallback model puts it second, and one that clears either
 * leaves the chain as is.
 */
export function syncModelChain(
  _current: ServerSettings,
  next: ServerSettings,
  patch: ServerSettingsPatch,
): ServerSettings {
  if (patch.modelChain !== undefined) {
    return withMirrors(next, dedupeModelChain(patch.modelChain));
  }
  if (patch.defaultModelSelection === undefined && patch.fallbackModelSelection === undefined) {
    return patch.providerInstances !== undefined && next.modelChainMigrated
      ? withMirrors(next, next.modelChain)
      : next;
  }
  const instances = next.providerInstances;
  let chain = next.modelChain;
  if (patch.fallbackModelSelection != null) {
    const entry = modelChainEntryOf(patch.fallbackModelSelection, instances);
    const rest = chain.filter((other) => !sameModelChainEntry(other, entry));
    chain = [...rest.slice(0, 1), entry, ...rest.slice(1)];
  }
  if (patch.defaultModelSelection != null) {
    chain = [modelChainEntryOf(patch.defaultModelSelection, instances), ...chain];
  }
  return withMirrors(next, dedupeModelChain(chain));
}
