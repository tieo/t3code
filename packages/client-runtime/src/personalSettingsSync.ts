// oxlint-disable effecttsgo/global-timers, effecttsgo/global-console -- Mobile preference subscriptions run outside an Effect runtime.
import type { ToolCallVisibility, SidebarProjectGroupingMode } from "@t3tools/contracts/settings";
import {
  isMobileBuiltInThemeId,
  parseMobileCustomThemes,
  type MobileThemeAppearance,
  type MobileThemeChoice,
} from "@t3tools/shared/mobileTheme";
import { createVividThemeColors, getDefaultThemeColors } from "@t3tools/shared/themeColors";
import type { createServerEnvironmentAtoms } from "./state/server.ts";
import { runAtomCommand } from "./state/runtime.ts";
import type { EnvironmentCatalogState } from "./state/connections.ts";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { DEFAULT_READ_ALOUD_SETTINGS, type ReadAloudSettings } from "@t3tools/contracts/readAloud";
import { isValidPersonalValue } from "@t3tools/contracts/personalSettings";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentTheme } from "@t3tools/contracts/server";

/**
 * A client keeps the value each key had when it last agreed with its environment (the baseline).
 * A local value that differs from it is an edit: pushed, stamped when it lands, so the later
 * write wins. A key only the environment changed is applied here.
 */

export interface PersonalSettingsSyncPlan {
  /** Values to write into this client. */
  readonly apply: Readonly<Record<string, unknown>>;
  /** Values to send to the environment. */
  readonly push: Readonly<Record<string, unknown>>;
  /** The baseline to keep afterwards. */
  readonly baseline: Readonly<Record<string, unknown>>;
}

const personalValuesEqual = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, index) => personalValuesEqual(item, b[index]));
  }
  const aRecord = a as Record<string, unknown>;
  const bRecord = b as Record<string, unknown>;
  const aKeys = Object.keys(aRecord).filter((key) => aRecord[key] !== undefined);
  const bKeys = Object.keys(bRecord).filter((key) => bRecord[key] !== undefined);
  return (
    aKeys.length === bKeys.length &&
    aKeys.every((key) => personalValuesEqual(aRecord[key], bRecord[key]))
  );
};

export function planPersonalSettingsSync(input: {
  readonly keys: ReadonlyArray<string>;
  /** What this client holds now; a key it cannot read is absent. */
  readonly local: Readonly<Record<string, unknown>>;
  /** What the environment holds now, values only. */
  readonly remote: Readonly<Record<string, unknown>>;
  readonly baseline: Readonly<Record<string, unknown>>;
  /** What a key has before anyone sets it, so an untouched key is never offered. */
  readonly defaults: Readonly<Record<string, unknown>>;
}): PersonalSettingsSyncPlan {
  const apply: Record<string, unknown> = {};
  const push: Record<string, unknown> = {};
  const baseline: Record<string, unknown> = { ...input.baseline };
  for (const key of input.keys) {
    if (!Object.hasOwn(input.local, key)) continue;
    const local = input.local[key];
    const hasRemote = Object.hasOwn(input.remote, key);
    const remote = input.remote[key];
    if (!Object.hasOwn(input.baseline, key)) {
      if (hasRemote) {
        if (!personalValuesEqual(local, remote)) apply[key] = remote;
        else baseline[key] = remote;
      } else if (!personalValuesEqual(local, input.defaults[key])) {
        push[key] = local;
        baseline[key] = local;
      } else {
        baseline[key] = local;
      }
      continue;
    }
    const known = input.baseline[key];
    if (!personalValuesEqual(local, known)) {
      push[key] = local;
      baseline[key] = local;
    } else if (hasRemote && !personalValuesEqual(remote, known)) {
      apply[key] = remote;
    }
  }
  return { apply, push, baseline };
}

type Values = Readonly<Record<string, unknown>>;
interface MobilePreferences {
  themeMode?: "light" | "dark" | "system";
  lightThemeId?: MobileThemeChoice;
  darkThemeId?: MobileThemeChoice;
  /** The synced theme library as the environment holds it; phones read it and never edit it. */
  customThemes?: ReadonlyArray<unknown>;
  language?: string;
  followUpBehavior?: "queue" | "steer";
  toolCallVisibility?: ToolCallVisibility;
  workingShelfEnabled?: boolean;
  boringSidebarEnabled?: boolean;
  projectGroupingMode?: SidebarProjectGroupingMode;
  mathRenderingEnabled?: boolean;
  readAloud?: ReadAloudSettings;
  personalBaseline?: string;
}

const fields = {
  "theme.themeAppearanceMode": ["themeMode", "system"],
  "theme.light": ["lightThemeId", "t3-code"],
  "theme.dark": ["darkThemeId", "t3-code"],
  "client.language": ["language", "en"],
  "client.followUpBehavior": ["followUpBehavior", "steer"],
  "client.toolCallVisibility": ["toolCallVisibility", "showAll"],
  "client.sidebarWorkingShelfEnabled": ["workingShelfEnabled", true],
  "client.boringSidebarEnabled": ["boringSidebarEnabled", false],
  "client.sidebarProjectGroupingMode": ["projectGroupingMode", "repository"],
  "client.mathRenderingEnabled": ["mathRenderingEnabled", false],
  "client.readAloud": ["readAloud", DEFAULT_READ_ALOUD_SETTINGS],
} as const satisfies Record<string, readonly [keyof MobilePreferences, unknown]>;

const publishedThemeColors = (
  theme: EnvironmentTheme,
  appearance: MobileThemeAppearance,
  colors: Readonly<Record<string, string>> | undefined,
) => ({
  ...(appearance === theme.appearance && theme.canvas !== undefined && theme.accent !== undefined
    ? createVividThemeColors(appearance, theme.canvas, theme.accent)
    : getDefaultThemeColors(appearance)),
  ...colors,
});

/**
 * A theme the environment publishes, shaped as a library entry this client renders. The web app
 * derives the same palettes from its config subscription; phones have no other path to them, so
 * the synced choice naming one reads as a web-only palette and is refused without this.
 */
const publishedThemeEntry = (theme: EnvironmentTheme) => {
  const variants: Record<string, unknown> = {};
  for (const appearance of ["light", "dark"] as const) {
    if (appearance === theme.appearance) continue;
    const colors = theme.variants?.[appearance];
    if (colors !== undefined)
      variants[appearance] = publishedThemeColors(theme, appearance, colors);
  }
  return {
    id: theme.id,
    label: theme.name,
    appearance: theme.appearance,
    colors: publishedThemeColors(theme, theme.appearance, theme.colors),
    ...(Object.keys(variants).length > 0 ? { variants } : {}),
  };
};

export function planMobileSettings(
  prefs: MobilePreferences,
  remote: Values,
  baseline: Values,
  reactNative = true,
  publishedThemes: ReadonlyArray<EnvironmentTheme> = [],
) {
  const local: Record<string, unknown> = {};
  const defaults: Record<string, unknown> = {};
  const incoming: Record<string, unknown> = {};
  const remoteLibrary = remote["theme.customThemes"];
  const publishedEntries = publishedThemes.map(publishedThemeEntry);
  const library = parseMobileCustomThemes([
    ...(Array.isArray(remoteLibrary) ? remoteLibrary : []),
    ...publishedEntries,
  ]);
  for (const [key, [name, fallback]] of Object.entries(fields)) {
    if (!reactNative && (name === "readAloud" || name === "mathRenderingEnabled")) continue;
    const value = prefs[name] ?? fallback;
    let other = remote[key];
    if (key === "theme.light" || key === "theme.dark") {
      if (value === "material-you") continue;
      other ??= remote["theme.theme"];
      if (other === "light" || other === "dark" || other === "system") other = "t3-code";
      if (
        other !== undefined &&
        !isMobileBuiltInThemeId(other) &&
        !library.some((theme) => theme.id === other)
      ) {
        // A web-only palette must survive first contact with a phone that has its own theme.
        if (!Object.hasOwn(baseline, key)) {
          defaults[key] = value;
          local[key] = value;
          continue;
        }
        other = undefined;
      }
    }
    local[key] = value;
    defaults[key] = fallback;
    if (other !== undefined && isValidPersonalValue(key, other)) incoming[key] = other;
  }
  const plan = planPersonalSettingsSync({
    keys: Object.keys(local),
    local,
    remote: incoming,
    baseline,
    defaults,
  });
  const patch: MobilePreferences = {};
  const clientEntries = Array.isArray(remoteLibrary) ? remoteLibrary : [];
  const clientIds = new Set(
    clientEntries.flatMap((entry) =>
      typeof entry === "object" && entry !== null && "id" in entry && typeof entry.id === "string"
        ? [entry.id]
        : [],
    ),
  );
  const mergedLibrary = [
    ...clientEntries,
    ...publishedEntries.filter((entry) => !clientIds.has(entry.id)),
  ];
  if (
    (Array.isArray(remoteLibrary) || publishedEntries.length > 0) &&
    !personalValuesEqual(mergedLibrary, prefs.customThemes)
  ) {
    patch.customThemes = mergedLibrary;
  }
  for (const [key, value] of Object.entries(plan.apply)) {
    Object.assign(patch, { [fields[key as keyof typeof fields][0]]: value });
  }
  const push = { ...plan.push };
  for (const key of ["theme.light", "theme.dark"]) {
    if (push[key] === "t3-code") push[key] = "system";
  }
  return { patch, push, baseline: { ...plan.baseline, ...plan.apply } };
}

function readAgreement(raw: string | undefined, environmentId: EnvironmentId): Values {
  if (!raw) return {};
  try {
    const saved = JSON.parse(raw);
    if (saved?.environmentId === environmentId && saved.values && typeof saved.values === "object")
      return saved.values;
  } catch (error) {
    console.warn("Could not read the mobile settings baseline", error);
  }
  return {};
}

export function startMobileSettingsSync(input: {
  registry: AtomRegistry.AtomRegistry;
  server: Pick<
    ReturnType<typeof createServerEnvironmentAtoms>,
    "getPersonalSettings" | "recordPersonalSettings" | "configValueAtom"
  >;
  catalog: Atom.Atom<EnvironmentCatalogState>;
  connected: Atom.Atom<ReadonlyArray<EnvironmentId>>;
  preferences: Atom.Atom<MobilePreferences | null>;
  reactNative: boolean;
  save: (patch: MobilePreferences) => Promise<void>;
}) {
  const { registry, server } = input;
  // A phone can also be connected to unrelated hosts. Keep one owner across disconnects.
  const ownerAtom = Atom.make((get) => {
    const catalog = get(input.catalog);
    if (!catalog.isReady) return;
    for (const [id, entry] of catalog.entries) {
      if (!entry.enabled || entry.unsupportedReason) continue;
      return get(server.recordPersonalSettings.permissionAtom(id)) ? id : undefined;
    }
  });
  const owner = () => registry.get(ownerAtom);
  let stopped = false;
  let running = false;
  let pending = false;
  const sync = async () => {
    const environmentId = owner();
    if (
      !environmentId ||
      !registry.get(input.connected).includes(environmentId) ||
      !registry.get(input.preferences)
    )
      return;
    const result = await runAtomCommand(registry, server.getPersonalSettings, {
      environmentId,
      input: {},
    });
    if (stopped || result._tag !== "Success" || owner() !== environmentId) return;
    const prefs = registry.get(input.preferences);
    if (!prefs) return;
    const remote = Object.fromEntries(
      Object.entries(result.value.entries).map(([key, entry]) => [key, entry.value]),
    );
    const plan = planMobileSettings(
      prefs,
      remote,
      readAgreement(prefs.personalBaseline, environmentId),
      input.reactNative,
      registry.get(input.server.configValueAtom(environmentId))?.environmentThemes ?? [],
    );
    if (Object.keys(plan.push).length) {
      const sent = await runAtomCommand(registry, server.recordPersonalSettings, {
        environmentId,
        input: { values: plan.push },
      });
      if (
        stopped ||
        sent._tag !== "Success" ||
        owner() !== environmentId ||
        registry.get(input.preferences) !== prefs
      )
        return;
    }
    const personalBaseline = JSON.stringify({ environmentId, values: plan.baseline });
    if (personalBaseline !== prefs.personalBaseline || Object.keys(plan.patch).length) {
      await input.save({ ...plan.patch, personalBaseline });
    }
  };
  const run = async () => {
    if (running) {
      pending = true;
      return;
    }
    running = true;
    try {
      do {
        pending = false;
        await sync();
      } while (pending);
    } catch (error) {
      console.warn("Mobile settings sync failed", error);
    } finally {
      running = false;
    }
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const schedule = () => {
    clearTimeout(timer);
    timer = setTimeout(() => void run(), 750);
  };
  const publishedThemesAtom = Atom.make((get) => {
    const id = get(ownerAtom);
    return id === undefined
      ? null
      : (get(input.server.configValueAtom(id))?.environmentThemes ?? null);
  });
  const dispose = [
    registry.subscribe(input.connected, schedule),
    registry.subscribe(input.preferences, schedule),
    registry.subscribe(ownerAtom, schedule),
    registry.subscribe(publishedThemesAtom, schedule),
  ];
  const interval = setInterval(() => void run(), 60000);
  schedule();
  return () => {
    stopped = true;
    pending = false;
    clearTimeout(timer);
    clearInterval(interval);
    for (const unsubscribe of dispose) unsubscribe();
  };
}
