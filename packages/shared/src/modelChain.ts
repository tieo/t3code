import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ModelChainEntry,
  type ModelSelection,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts";

type ProviderInstances = ServerSettings["providerInstances"];

/** A built-in driver's default instance is named after the driver and may have no entry. */
function instanceDriver(
  instances: ProviderInstances,
  instanceId: ModelSelection["instanceId"],
): ProviderDriverKind {
  return instances[instanceId]?.driver ?? ProviderDriverKind.make(instanceId);
}

function modelChainEntryOf(
  selection: ModelSelection,
  instances: ProviderInstances,
): ModelChainEntry {
  return {
    driver: instanceDriver(instances, selection.instanceId),
    model: selection.model,
    ...(selection.options === undefined ? {} : { options: selection.options }),
  };
}

export const sameModelChainEntry = (
  a: Pick<ModelChainEntry, "driver" | "model">,
  b: Pick<ModelChainEntry, "driver" | "model">,
) => a.driver === b.driver && a.model === b.model;

/** The chain without repeats of an earlier entry's driver and model. */
export function dedupeModelChain(
  order: ReadonlyArray<ModelChainEntry>,
): ReadonlyArray<ModelChainEntry> {
  return order.filter(
    (entry, index) => order.findIndex((other) => sameModelChainEntry(entry, other)) === index,
  );
}

/**
 * A selection for `entry` on a concrete instance, for code that reads one selection: `preferred`
 * keeps its instance while it runs the entry's driver, else the driver's first configured enabled
 * instance, else its default instance.
 */
function modelChainEntrySelection(
  entry: ModelChainEntry,
  instances: ProviderInstances,
  preferred: ModelSelection | null,
): ModelSelection {
  const configured = Object.entries(instances).find(
    ([, instance]) => instance.driver === entry.driver && instance.enabled !== false,
  )?.[0];
  const instanceId =
    preferred !== null && instanceDriver(instances, preferred.instanceId) === entry.driver
      ? preferred.instanceId
      : ProviderInstanceId.make(configured ?? entry.driver);
  return {
    instanceId,
    model: entry.model,
    ...(entry.options === undefined ? {} : { options: entry.options }),
  };
}

/** The default and fallback models as the first entries of a chain. */
function modelChainFromSelections(
  selections: ReadonlyArray<ModelSelection | null>,
  instances: ProviderInstances,
): ReadonlyArray<ModelChainEntry> {
  return dedupeModelChain(
    selections.flatMap((selection) =>
      selection === null ? [] : [modelChainEntryOf(selection, instances)],
    ),
  );
}

/** Builds the chain from the default and fallback models once, for settings saved before it. */
export function migrateModelChain(settings: ServerSettings): ServerSettings {
  if (settings.modelChainMigrated) return settings;
  return {
    ...settings,
    modelChain:
      settings.modelChain.length > 0
        ? settings.modelChain
        : modelChainFromSelections(
            [settings.defaultModelSelection, settings.fallbackModelSelection],
            settings.providerInstances,
          ),
    modelChainMigrated: true,
  };
}

/**
 * Keeps the chain and its mirrors in step after a patch: a new chain sets the default and fallback
 * models, and a client that writes those (an older one) changes the chain's first two entries.
 */
export function syncModelChain(
  current: ServerSettings,
  next: ServerSettings,
  patch: ServerSettingsPatch,
): ServerSettings {
  const instances = next.providerInstances;
  if (patch.modelChain !== undefined) {
    const order = dedupeModelChain(patch.modelChain);
    const [first, second] = order;
    return {
      ...next,
      modelChain: order,
      modelChainMigrated: true,
      defaultModelSelection:
        first === undefined
          ? null
          : modelChainEntrySelection(first, instances, current.defaultModelSelection),
      fallbackModelSelection:
        second === undefined
          ? null
          : modelChainEntrySelection(second, instances, current.fallbackModelSelection),
    };
  }
  if (patch.defaultModelSelection === undefined && patch.fallbackModelSelection === undefined) {
    return next;
  }
  const [currentFirst, currentSecond, ...rest] = current.modelChain;
  const first =
    patch.defaultModelSelection !== undefined
      ? patch.defaultModelSelection === null
        ? undefined
        : modelChainEntryOf(patch.defaultModelSelection, instances)
      : currentFirst;
  const second =
    patch.fallbackModelSelection !== undefined
      ? patch.fallbackModelSelection === null
        ? undefined
        : modelChainEntryOf(patch.fallbackModelSelection, instances)
      : currentSecond;
  return {
    ...next,
    modelChain: dedupeModelChain(
      [first, second, ...rest].flatMap((entry) => (entry === undefined ? [] : [entry])),
    ),
    modelChainMigrated: true,
  };
}
