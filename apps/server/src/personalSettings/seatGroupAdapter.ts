import * as Layer from "effect/Layer";

import {
  makePersonalSettingsAdapter,
  type ModelChainEntryRunsHere,
  PersonalSettingsAdapter,
} from "./PersonalSettingsAdapter.ts";
import { resolveProviderInstanceEnabled } from "@t3tools/contracts/settings";

/**
 * Seat groups decide where a model chain entry runs: only a configured, enabled instance of the
 * entry's driver in the entry's group serves it, never a driver's unconfigured default. A machine
 * holding only some groups' seats (a work laptop with its own accounts) never gains an entry for
 * a provider it has no seat of.
 */
const seatGroupRunsEntry: ModelChainEntryRunsHere = (entry, settings) => {
  if (entry.instanceId !== undefined) {
    const pinned = settings.providerInstances[entry.instanceId];
    return (
      pinned !== undefined &&
      pinned.driver === entry.driver &&
      resolveProviderInstanceEnabled(pinned) &&
      (entry.seatGroup === undefined || pinned.seatGroup === entry.seatGroup)
    );
  }
  return Object.values(settings.providerInstances).some(
    (instance) =>
      instance.driver === entry.driver &&
      resolveProviderInstanceEnabled(instance) &&
      (entry.seatGroup === undefined || instance.seatGroup === entry.seatGroup),
  );
};

export const layer = Layer.succeed(
  PersonalSettingsAdapter,
  makePersonalSettingsAdapter(seatGroupRunsEntry),
);
