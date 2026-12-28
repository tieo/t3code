import * as Layer from "effect/Layer";

import {
  makePersonalSettingsAdapter,
  type ModelChainEntryRunsHere,
  PersonalSettingsAdapter,
} from "./PersonalSettingsAdapter.ts";
import { resolveProviderInstanceEnabled } from "@t3tools/contracts/settings";

/**
 * Only a configured, enabled instance of the entry's driver in the entry's group serves it,
 * never a driver's unconfigured default. An entry without a group serves only seats without
 * one, so a machine never gains an entry for a provider it has no seat of in that group.
 */
const seatGroupRunsEntry: ModelChainEntryRunsHere = (entry, settings) => {
  if (entry.instanceId !== undefined) {
    const pinned = settings.providerInstances[entry.instanceId];
    return (
      pinned !== undefined &&
      pinned.driver === entry.driver &&
      resolveProviderInstanceEnabled(pinned) &&
      pinned.seatGroup === entry.seatGroup
    );
  }
  return Object.values(settings.providerInstances).some(
    (instance) =>
      instance.driver === entry.driver &&
      resolveProviderInstanceEnabled(instance) &&
      instance.seatGroup === entry.seatGroup,
  );
};

export const layer = Layer.succeed(
  PersonalSettingsAdapter,
  makePersonalSettingsAdapter(seatGroupRunsEntry),
);
