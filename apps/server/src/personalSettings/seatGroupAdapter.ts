import * as Layer from "effect/Layer";

import {
  makePersonalSettingsAdapter,
  type ModelChainEntryRunsHere,
  PersonalSettingsAdapter,
} from "./PersonalSettingsAdapter.ts";
import { resolveProviderInstanceEnabled } from "@t3tools/contracts/settings";

/**
 * Only a configured, enabled instance in the entry's declared group serves a grouped entry,
 * and only on a host declaring that group; ungrouped entries serve only ungrouped seats.
 */
const seatGroupRunsEntry: ModelChainEntryRunsHere = (entry, settings) => {
  if (
    entry.seatGroup !== undefined &&
    settings.hostSeatGroups.length > 0 &&
    !settings.hostSeatGroups.some((group) => group === entry.seatGroup)
  ) {
    return false;
  }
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
