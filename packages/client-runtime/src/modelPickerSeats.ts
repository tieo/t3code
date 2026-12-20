import { formatMessageTimestamp } from "@t3tools/shared/messageTimestamp";
import {
  defaultInstanceIdForDriver,
  isManagedDriverAllowed,
  isProviderDriverKind,
  PROVIDER_DISPLAY_NAMES,
  resolveProjectProviderInstanceEnabled,
  resolveReportedProviderEnabled,
  type ModelPreferences,
  type ModelSelection,
  type ProjectId,
  type ProviderInstanceId,
  type ServerConfig,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import { modelFavoriteChanges, resolveModelFavoriteSlug } from "@t3tools/shared/serverSettings";
import {
  pickBySeatRoom,
  seatCannotRun,
  seatModelRoom,
  seatRoutingScore,
  planUsageWindows,
  seatWindowMeters,
  SEAT_READINGS_FRESH_MS,
} from "@t3tools/shared/usageLimits";
import { resolveProviderInstanceDisplayName } from "./state/providerInstanceDisplay.ts";

type Favorite = ModelPreferences["favorites"][number];

export function modelPickerAccessNotices(
  config: ServerConfig | null | undefined,
  projectId: ProjectId | null,
  lockedInstanceId?: ProviderInstanceId,
) {
  return (config?.providers ?? []).flatMap((provider) => {
    const { instanceId, driver, accessRecovery, availability } = provider;
    if (
      !accessRecovery ||
      (availability !== "unavailable" && accessRecovery.unknownSince === undefined) ||
      (lockedInstanceId !== undefined && instanceId !== lockedInstanceId) ||
      (isProviderDriverKind(driver) && !isManagedDriverAllowed(config?.managedPolicy, driver)) ||
      !(config?.settings
        ? resolveProjectProviderInstanceEnabled(config.settings, projectId, instanceId)
        : provider.enabled)
    ) {
      return [];
    }
    return [
      {
        instanceId,
        driver,
        name: resolveProviderInstanceDisplayName(provider),
        message: provider.unavailableReason ?? provider.message,
        recovery: accessRecovery,
        // Rechecks that got no answer since the refusal leave the access unknown, not refused.
        access:
          accessRecovery.unknownSince !== undefined
            ? ({ state: "unknown", since: accessRecovery.unknownSince } as const)
            : ({ state: "refused", lastSeen: accessRecovery.deniedAt } as const),
      },
    ];
  });
}

export interface SeatPick {
  readonly tab: string;
  readonly instanceId: ProviderInstanceId;
}

export function modelPickerSeats(
  settings: ServerSettings | undefined,
  providers: readonly ServerProvider[],
  current: ModelSelection | null,
  now: number,
  projectId: ProjectId | null = null,
  pick?: SeatPick,
  running?: ReadonlyMap<ProviderInstanceId, number>,
) {
  const instances = settings?.providerInstances;
  const byId = new Map(providers.map((p) => [p.instanceId, p]));
  const groupOf = (id: ProviderInstanceId) => instances?.[id]?.seatGroup;
  const projectDefault = projectId
    ? settings?.projectSettingsOverrides?.[projectId]?.defaultModelSelection
    : null;
  const preferred = projectDefault ?? settings?.defaultModelSelection;
  const groups = new Set(
    Object.values(instances ?? {}).flatMap((seat) => (seat.seatGroup ? [seat.seatGroup] : [])),
  );
  const group =
    (current && groupOf(current.instanceId)) ??
    (preferred && groupOf(preferred.instanceId)) ??
    settings?.modelChain?.[0]?.seatGroup ??
    (groups.size === 1 ? groups.values().next().value : undefined);

  // The representative drives navigation only. A model may live on a different seat.
  const tabs = new Map<string, ServerProvider>();
  const visible = (id: ProviderInstanceId) => {
    const seat = instances?.[id];
    if (!seat?.seatGroup) return true;
    return seat.seatGroup === (group ?? groupOf(defaultInstanceIdForDriver(seat.driver)));
  };
  const priority = (p: ServerProvider) => {
    if (p.instanceId === current?.instanceId) return 4;
    if (
      !p.enabled ||
      !p.installed ||
      p.auth.status === "unauthenticated" ||
      p.availability === "unavailable"
    )
      return 0;
    if (p.instanceId === preferred?.instanceId) return 3;
    return p.instanceId === defaultInstanceIdForDriver(p.driver) ? 2 : 1;
  };
  for (const provider of providers) {
    if (!groupOf(provider.instanceId) || !visible(provider.instanceId)) continue;
    const previous = tabs.get(provider.driver);
    if (!previous || priority(provider) > priority(previous)) tabs.set(provider.driver, provider);
  }
  const tabOf = (id: ProviderInstanceId) => {
    const seat = instances?.[id];
    return seat?.seatGroup ? (tabs.get(seat.driver)?.instanceId ?? id) : id;
  };
  const labelOf = (id: ProviderInstanceId) => {
    const seat = instances?.[id];
    return seat?.seatGroup ? (PROVIDER_DISPLAY_NAMES[seat.driver] ?? seat.driver) : undefined;
  };
  const activeSlug =
    current &&
    resolveModelFavoriteSlug(providers, { provider: current.instanceId, model: current.model });
  // Only rows already admitted by the client's catalog, policy and continuation filters compete.
  function project<T>(
    rows: readonly T[],
    identify: (row: T) => Favorite,
    disabled?: (row: T) => boolean,
    isSelected?: (row: T) => boolean,
  ) {
    if (groups.size === 0) return rows;
    const buckets = new Map<string, T[]>();
    for (const row of rows) {
      const { provider, model } = identify(row);
      if (!visible(provider)) continue;
      if (pick && tabOf(provider) === pick.tab && provider !== pick.instanceId) continue;
      const key = JSON.stringify([tabOf(provider), model]);
      const bucket = buckets.get(key);
      if (bucket) bucket.push(row);
      else buckets.set(key, [row]);
    }
    return Array.from(buckets.values(), (bucket) => {
      if (bucket.length === 1) return bucket[0]!;
      const selected = bucket.find((row) => {
        if (isSelected) return isSelected(row);
        const { provider, model } = identify(row);
        return provider === current?.instanceId && model === activeSlug;
      });
      if (selected !== undefined) return selected;
      // A seat that cannot run never stands for its model while another seat can.
      const runnable = bucket.filter((row) => {
        const seat = byId.get(identify(row).provider);
        return seat !== undefined && !seatCannotRun(seat);
      });
      const open = runnable.length > 0 ? runnable : bucket;
      const eligible = disabled ? open.filter((row) => !disabled(row)) : open;
      if (eligible.length <= 1) return eligible[0] ?? bucket[0]!;
      const candidates = eligible.map((row) => {
        const { provider: instanceId, model } = identify(row);
        const seat = byId.get(instanceId)!;
        return {
          row,
          instanceId,
          model,
          room: seatModelRoom(seat, model, now),
          score: seatRoutingScore(seat, model, now, running?.get(instanceId)),
        };
      });
      return (
        pickBySeatRoom([null], () => candidates)?.candidate ??
        candidates.find((c) => tabOf(c.instanceId) === c.instanceId) ??
        candidates[0]!
      ).row;
    });
  }
  function choices(tab: string, smartLabel: string) {
    const matches = providers.filter(
      (p) =>
        visible(p.instanceId) &&
        tabOf(p.instanceId) === tab &&
        p.enabled &&
        p.installed &&
        p.auth.status !== "unauthenticated" &&
        !seatCannotRun(p) &&
        (!settings || resolveReportedProviderEnabled(settings, projectId, p)),
    );
    if (matches.length < 2 && pick?.tab !== tab) return [];
    const label = (p: ServerProvider) =>
      instances?.[p.instanceId]?.displayName || resolveProviderInstanceDisplayName(p);
    const active = matches.find((p) => p.instanceId === current?.instanceId);
    return [
      {
        label: smartLabel,
        pick: undefined,
        selected: pick?.tab !== tab,
        detail: active && pick?.tab !== tab ? label(active) : "",
      },
      ...matches.map((p) => {
        const usage = p.usageLimits;
        const fresh =
          usage &&
          !usage.unavailable &&
          !usage.needsUsageAccess &&
          now - Date.parse(usage.checkedAt) <= SEAT_READINGS_FRESH_MS;
        const windows =
          fresh && p.unknownSince === undefined && !usage.zeroSpendCap
            ? planUsageWindows(p.driver, usage.windows).filter(
                (w) => !active || !current || seatWindowMeters(p, w, current.model),
              )
            : [];
        const window = windows.every((w) => !w.resetsAt || Date.parse(w.resetsAt) > now)
          ? windows.reduce<(typeof windows)[number] | undefined>(
              (mostUsed, w) => (!mostUsed || w.usedPercent > mostUsed.usedPercent ? w : mostUsed),
              undefined,
            )
          : undefined;
        const reset = window?.resetsAt ? Date.parse(window.resetsAt) : undefined;
        const detail =
          window && (reset === undefined || reset > now)
            ? [
                window.usedPercent + "%",
                ...(reset === undefined ? [] : [formatMessageTimestamp(window.resetsAt!, now)]),
              ].join(" · ")
            : "";
        return {
          label: label(p),
          pick: { tab, instanceId: p.instanceId },
          selected: pick?.tab === tab && pick.instanceId === p.instanceId,
          detail,
        };
      }),
    ];
  }
  return { project, visible, tabOf, labelOf, choices };
}

export function pickerFavorites(
  settings: ServerSettings | undefined,
  providers: readonly ServerProvider[],
  favorites: readonly Favorite[],
) {
  const key = ({ provider, model }: Favorite) => {
    const seat = settings?.providerInstances?.[provider];
    return JSON.stringify(
      seat?.seatGroup ? [seat.driver, seat.seatGroup, model] : [provider, model],
    );
  };
  const saved = new Map<string, Favorite[]>();
  for (const favorite of favorites) {
    const k = key({ ...favorite, model: resolveModelFavoriteSlug(providers, favorite) });
    const list = saved.get(k);
    if (list) list.push(favorite);
    else saved.set(k, [favorite]);
  }
  return {
    has: (row: Favorite) => saved.has(key(row)),
    changes: (row: Favorite, favorite: boolean) => {
      const matches = saved.get(key(row)) ?? [];
      const changes = modelFavoriteChanges(providers, matches, row, favorite);
      if (favorite) return changes;
      return [
        ...changes,
        ...matches
          .filter((match) => match.provider !== row.provider)
          .map((match) => ({ ...match, favorite })),
      ];
    },
  };
}

/** A seat link names an instance on the serving environment. Driver aliases and
 * the automatic seat chooser must never redirect it to another account. */
export function resolveSeatLink(
  search: string,
  config: ServerConfig,
  projectId: ProjectId,
  now: number,
): { kind: "ordinary" | "unavailable" } | { kind: "selected"; selection: ModelSelection } {
  const values = new URLSearchParams(search).getAll("seat");
  if (values.length === 0) return { kind: "ordinary" };
  const [id] = values;
  if (!id || values.length !== 1) return { kind: "unavailable" };
  const seat = config.providers.find((entry) => entry.instanceId === id);
  if (
    !seat ||
    !seat.enabled ||
    !seat.installed ||
    seat.auth.status === "unauthenticated" ||
    seatCannotRun(seat) ||
    (seat.status !== "ready" && seat.status !== "warning") ||
    (isProviderDriverKind(seat.driver) &&
      !isManagedDriverAllowed(config.managedPolicy, seat.driver)) ||
    !resolveReportedProviderEnabled(config.settings, projectId, seat) ||
    !modelPickerSeats(config.settings, config.providers, null, now, projectId).visible(
      seat.instanceId,
    )
  ) {
    return { kind: "unavailable" };
  }
  const offered = seat.models.filter(
    (model) =>
      !seat.subProviders?.some(
        (sub) => sub.name === model.subProvider && sub.unavailableReason !== undefined,
      ),
  );
  const model = offered.find((entry) => entry.isDefault) ?? offered[0];
  return model
    ? {
        kind: "selected",
        selection: { instanceId: seat.instanceId, model: model.slug, seatMode: "exact" },
      }
    : { kind: "unavailable" };
}
