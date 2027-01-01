import { isModelSelectionProviderEnabled } from "@t3tools/shared/serverSettings";
import * as Context from "effect/Context";
import {
  isUnconfiguredDefaultInstanceEnabled,
  type ModelChainEntry,
  resolveProviderInstanceEnabled,
  type ServerSettings,
} from "@t3tools/contracts/settings";
import type { PersonalServerSettingKey } from "@t3tools/contracts/personalSettings";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";

/** What this machine does with a synced value: apply this value, or keep its own. */
export type PersonalSettingApplication =
  | { readonly apply: true; readonly value: unknown }
  | { readonly apply: false };

/**
 * Turns synced values into what this machine can use, and local edits back into synced values.
 * Values that name provider instances are personal as a choice but local in what they point at:
 * a machine applies only what it can run, and an edit made here keeps the parts it cannot see.
 */
export class PersonalSettingsAdapter extends Context.Service<
  PersonalSettingsAdapter,
  {
    readonly toLocal: (
      key: PersonalServerSettingKey,
      value: unknown,
      settings: ServerSettings,
    ) => PersonalSettingApplication;
    readonly fromLocal: (
      key: PersonalServerSettingKey,
      localValue: unknown,
      syncedValue: unknown,
      settings: ServerSettings,
    ) => unknown;
  }
>()("t3/personalSettings/PersonalSettingsAdapter") {}

const MODEL_SELECTION_KEYS = new Set<PersonalServerSettingKey>([
  "textGenerationModelSelection",
  "sourceControlWriterModelSelection",
  "reviewGuideModelSelection",
  "speechPostProcessingModelSelection",
]);

export type ModelChainEntryRunsHere = (entry: ModelChainEntry, settings: ServerSettings) => boolean;

const sameChainStep = (a: ModelChainEntry, b: ModelChainEntry) =>
  a.driver === b.driver &&
  a.model === b.model &&
  a.seatGroup === b.seatGroup &&
  a.instanceId === b.instanceId;

const isModelChain = (value: unknown): value is ReadonlyArray<ModelChainEntry> =>
  Array.isArray(value);

/**
 * A chain edited here, written back with the steps this machine cannot see. Each unseen step
 * stays after the visible step it followed in the synced chain, or at the start when none did.
 */
const restoreUnseenSteps = (
  local: ReadonlyArray<ModelChainEntry>,
  synced: ReadonlyArray<ModelChainEntry>,
  seen: (entry: ModelChainEntry) => boolean,
): ReadonlyArray<ModelChainEntry> => {
  const unseenAfter = new Map<number, ModelChainEntry[]>();
  let anchor = -1;
  for (const entry of synced) {
    const localIndex = local.findIndex((step) => sameChainStep(step, entry));
    if (seen(entry)) {
      if (localIndex >= 0) anchor = localIndex;
      continue;
    }
    if (localIndex >= 0) continue;
    unseenAfter.set(anchor, [...(unseenAfter.get(anchor) ?? []), entry]);
  }
  return [
    ...(unseenAfter.get(-1) ?? []),
    ...local.flatMap((step, index) => [step, ...(unseenAfter.get(index) ?? [])]),
  ];
};

/** Whether an instance id names an instance this machine runs. */
const instanceIsLocal = (id: string, settings: ServerSettings): boolean => {
  const instanceId = ProviderInstanceId.make(id);
  const configured = settings.providerInstances[instanceId];
  return configured !== undefined
    ? resolveProviderInstanceEnabled(configured)
    : isUnconfiguredDefaultInstanceEnabled(instanceId);
};

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const providerOf = (favorite: unknown): string | null =>
  isRecord(favorite) && typeof favorite.provider === "string" ? favorite.provider : null;

/**
 * Builds the adapter around one rule for which model chain entries run on a machine. A value
 * bound to provider instances (the chain, model selections, favorites, per-instance model
 * preferences) applies here only for the instances this machine has; an edit made here is written
 * back with the parts for other machines' instances kept.
 */
export const makePersonalSettingsAdapter = (
  entryRunsHere: ModelChainEntryRunsHere,
): PersonalSettingsAdapter["Service"] => ({
  toLocal: (key, value, settings) => {
    if (key === "modelChain") {
      if (!isModelChain(value)) return { apply: false };
      return { apply: true, value: value.filter((entry) => entryRunsHere(entry, settings)) };
    }
    if (key === "favorites") {
      if (!Array.isArray(value)) return { apply: false };
      return {
        apply: true,
        value: value.filter((favorite) => {
          const provider = providerOf(favorite);
          return provider !== null && instanceIsLocal(provider, settings);
        }),
      };
    }
    if (key === "providerModelPreferences") {
      if (!isRecord(value)) return { apply: false };
      return {
        apply: true,
        value: Object.fromEntries(
          Object.entries(value).filter(([instanceId]) => instanceIsLocal(instanceId, settings)),
        ),
      };
    }
    if (MODEL_SELECTION_KEYS.has(key)) {
      if (value === null) return { apply: true, value };
      if (!isRecord(value) || !("instanceId" in value)) return { apply: false };
      return isModelSelectionProviderEnabled(settings, value as never)
        ? { apply: true, value }
        : { apply: false };
    }
    return { apply: true, value };
  },
  fromLocal: (key, localValue, syncedValue, settings) => {
    if (key === "modelChain" && isModelChain(localValue) && isModelChain(syncedValue)) {
      return restoreUnseenSteps(localValue, syncedValue, (entry) => entryRunsHere(entry, settings));
    }
    if (key === "favorites" && Array.isArray(localValue) && Array.isArray(syncedValue)) {
      const elsewhere = syncedValue.filter((favorite) => {
        const provider = providerOf(favorite);
        return provider === null || !instanceIsLocal(provider, settings);
      });
      return [...localValue, ...elsewhere];
    }
    if (key === "providerModelPreferences" && isRecord(localValue) && isRecord(syncedValue)) {
      const elsewhere = Object.entries(syncedValue).filter(
        ([instanceId]) => !instanceIsLocal(instanceId, settings),
      );
      return { ...Object.fromEntries(elsewhere), ...localValue };
    }
    return localValue;
  },
});
