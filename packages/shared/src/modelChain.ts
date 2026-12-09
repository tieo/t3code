import {
  ProviderDriverKind,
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

export function modelChainEntryOf(
  selection: ModelSelection,
  instances: ProviderInstances,
): ModelChainEntry {
  return {
    instanceId: selection.instanceId,
    driver: instanceDriver(instances, selection.instanceId),
    model: selection.model,
    ...(selection.options === undefined ? {} : { options: selection.options }),
  };
}

/** The same entry: one model on one seat. */
export const sameModelChainEntry = (
  a: Pick<ModelChainEntry, "instanceId" | "model">,
  b: Pick<ModelChainEntry, "instanceId" | "model">,
) => a.instanceId === b.instanceId && a.model === b.model;

/** The chain without repeats of an earlier entry's seat and model. */
export function dedupeModelChain(
  order: ReadonlyArray<ModelChainEntry>,
): ReadonlyArray<ModelChainEntry> {
  return order.filter(
    (entry, index) => order.findIndex((other) => sameModelChainEntry(entry, other)) === index,
  );
}

function modelChainEntrySelection(entry: ModelChainEntry | undefined): ModelSelection | null {
  return entry === undefined
    ? null
    : {
        instanceId: entry.instanceId,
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
    defaultModelSelection: modelChainEntrySelection(chain[0]),
    fallbackModelSelection: modelChainEntrySelection(chain[1]),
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
            [settings.defaultModelSelection, settings.fallbackModelSelection].flatMap(
              (selection) =>
                selection === null
                  ? []
                  : [modelChainEntryOf(selection, settings.providerInstances)],
            ),
          ),
    modelChainMigrated: true,
  };
}

/**
 * Keeps the chain and its mirrors in step after a patch. A new chain sets the mirrors. An older
 * client that writes the default model puts it on top and pushes the old first entry down, one
 * that writes a fallback model puts it second, and one that clears either leaves the chain as is.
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
    return next;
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

/** Whether `entry` names `driver`'s `model`, on any seat: the chain walk takes it on the thread's group. */
export const chainEntryNamesModel = (
  entry: Pick<ModelChainEntry, "driver" | "model">,
  driver: string,
  model: string,
) => entry.driver === driver && entry.model === model;
