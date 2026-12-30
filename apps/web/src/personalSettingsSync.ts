import { planPersonalSettingsSync } from "@t3tools/client-runtime/personal-settings-sync";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";

import {
  ensureClientSettingsHydrated,
  getClientSettings,
  subscribeClientSettings,
  updateClientSettings,
} from "./hooks/useSettings";
import {
  getThemeSnapshot,
  refreshTheme,
  setAppearanceMode,
  setTheme,
  setThemeHalf,
  readThemeHalvesRaw,
  subscribeRenderedAppearance,
} from "./hooks/useTheme";
import {
  reconcileCustomThemes,
  subscribeToCustomThemes,
  isKnownThemePreference,
} from "./themePalette";
import { appAtomRegistry } from "./rpc/atomRegistry";
import { environmentCatalog } from "./connection/catalog";
import { isHostedStaticApp } from "./hostedPairing";
import { localEnvironmentIdAtom } from "./state/primaryEnvironment";
import { serverEnvironment } from "./state/server";
import * as Atom from "effect/reactivity/Atom";
import { DEFAULT_CLIENT_SETTINGS, type ClientSettings } from "@t3tools/contracts/settings";
import {
  PERSONAL_CLIENT_SETTING_KEYS,
  personalClientKey,
} from "@t3tools/contracts/personalSettings";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

const syncEnvironmentAtom = Atom.make((get) => {
  const local = get(localEnvironmentIdAtom);
  if (local !== null || !isHostedStaticApp()) return local;
  for (const [id, entry] of get(environmentCatalog.catalogValueAtom).entries) {
    if (entry.enabled && !entry.unsupportedReason) return id;
  }
  return null;
});

const canSyncAtom = Atom.make((get) =>
  get(serverEnvironment.recordPersonalSettings.permissionAtom(get(syncEnvironmentAtom))),
);

type LinkStatus = {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly lastSyncedAt: string | null;
  readonly problem: string | null;
};
export const personalSyncStatusAtom = Atom.make<readonly LinkStatus[] | "unavailable" | null>(
  null,
).pipe(Atom.keepAlive);
const BASELINE_STORAGE_PREFIX = "t3code:personal-settings-baseline:v1:";
/** The environment hears other machines' edits on its own schedule; this is how often it is asked. */
const REFRESH_INTERVAL_MS = 60_000;
const LOCAL_CHANGE_DEBOUNCE_MS = 750;

const LIBRARY_KEY = "theme.customThemes";
const THEME_KEY = "theme.theme";
const APPEARANCE_MODE_KEY = "theme.themeAppearanceMode";

const CLIENT_KEYS = PERSONAL_CLIENT_SETTING_KEYS.map(personalClientKey);
const SYNCED_KEYS = [THEME_KEY, APPEARANCE_MODE_KEY, "theme.light", "theme.dark", ...CLIENT_KEYS];

const DEFAULTS: Record<string, unknown> = {
  "theme.light": null,
  "theme.dark": null,
  [THEME_KEY]: "system",
  [APPEARANCE_MODE_KEY]: "system",
  ...Object.fromEntries(
    PERSONAL_CLIENT_SETTING_KEYS.map((key) => [
      personalClientKey(key),
      DEFAULT_CLIENT_SETTINGS[key],
    ]),
  ),
};

function readLocalValues(): Record<string, unknown> {
  const theme = getThemeSnapshot();
  const halves = readThemeHalvesRaw();
  const settings = getClientSettings();
  return {
    "theme.light": halves.light ?? null,
    "theme.dark": halves.dark ?? null,
    [THEME_KEY]: theme.theme,
    [APPEARANCE_MODE_KEY]: theme.appearanceMode,
    ...Object.fromEntries(
      PERSONAL_CLIENT_SETTING_KEYS.map((key) => [personalClientKey(key), settings[key]]),
    ),
  };
}

function readBaseline(environmentId: EnvironmentId): Record<string, unknown> {
  try {
    const stored = window.localStorage.getItem(`${BASELINE_STORAGE_PREFIX}${environmentId}`);
    const parsed: unknown = stored === null ? {} : JSON.parse(stored);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function writeBaseline(environmentId: EnvironmentId, baseline: Record<string, unknown>): void {
  try {
    window.localStorage.setItem(
      `${BASELINE_STORAGE_PREFIX}${environmentId}`,
      JSON.stringify(baseline),
    );
  } catch (error) {
    console.warn("[personal-settings] could not keep the sync baseline", error);
  }
}

/** Writes one synced value into this client; false when this client refuses it. */
function applyLocalValue(key: string, value: unknown): boolean {
  if (key === "theme.light" || key === "theme.dark") {
    return (
      (value === null || (typeof value === "string" && isKnownThemePreference(value))) &&
      setThemeHalf(key === "theme.light" ? "light" : "dark", value)
    );
  }
  if (key === THEME_KEY)
    return typeof value === "string" && isKnownThemePreference(value) && setTheme(value);
  if (key === APPEARANCE_MODE_KEY) {
    return (
      (value === "light" || value === "dark" || value === "system") && setAppearanceMode(value)
    );
  }
  const name = key.slice("client.".length) as keyof ClientSettings;
  void updateClientSettings({ [name]: value } as Partial<ClientSettings>);
  return true;
}

async function syncOnce(environmentId: EnvironmentId): Promise<void> {
  if (!appAtomRegistry.get(canSyncAtom)) {
    appAtomRegistry.set(personalSyncStatusAtom, "unavailable");
    return;
  }
  await ensureClientSettingsHydrated();
  const fetched = await runAtomCommand(
    appAtomRegistry,
    serverEnvironment.getPersonalSettings,
    { environmentId, input: {} },
    { reportFailure: false },
  );
  if (environmentId !== appAtomRegistry.get(syncEnvironmentAtom)) return;
  if (fetched._tag !== "Success") {
    appAtomRegistry.set(personalSyncStatusAtom, "unavailable");
    return;
  }
  appAtomRegistry.set(personalSyncStatusAtom, fetched.value.links ?? null);
  const remote = Object.fromEntries(
    Object.entries(fetched.value.entries).map(([key, entry]) => [key, entry.value]),
  );
  const stored = readBaseline(environmentId);
  const plan = planPersonalSettingsSync({
    keys: SYNCED_KEYS,
    local: readLocalValues(),
    remote,
    baseline: stored,
    defaults: DEFAULTS,
  });
  const baseline: Record<string, unknown> = { ...plan.baseline };
  const push = { ...plan.push };
  try {
    const library = reconcileCustomThemes(
      Object.hasOwn(remote, LIBRARY_KEY) ? remote[LIBRARY_KEY] : [],
      Object.hasOwn(remote, LIBRARY_KEY) ? (stored[LIBRARY_KEY] ?? []) : [],
    );
    if (library.changed) refreshTheme({ preservePreview: true });
    if (library.push) push[LIBRARY_KEY] = library.themes;
    baseline[LIBRARY_KEY] = library.themes;
  } catch (error) {
    console.warn("[personal-settings] could not reconcile theme library", error);
    delete push[THEME_KEY];
    if (Object.hasOwn(stored, THEME_KEY)) baseline[THEME_KEY] = stored[THEME_KEY];
    else delete baseline[THEME_KEY];
  }
  for (const [key, value] of Object.entries(plan.apply)) {
    if (applyLocalValue(key, value)) {
      baseline[key] = value;
      // setTheme clears both overrides, including unchanged halves the planner skipped.
      if (key === THEME_KEY) {
        for (const half of ["theme.light", "theme.dark"]) {
          if (!(half in plan.apply) && baseline[half] != null)
            applyLocalValue(half, baseline[half]);
        }
      }
    }
  }
  if (Object.keys(push).length > 0) {
    const recorded = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.recordPersonalSettings,
      { environmentId, input: { values: push } },
      { reportFailure: false },
    );
    if (recorded._tag !== "Success") {
      appAtomRegistry.set(personalSyncStatusAtom, "unavailable");
      // Nothing landed: the edits stay edits and go out with the next run.
      for (const key of Object.keys(push)) {
        if (Object.hasOwn(stored, key)) baseline[key] = stored[key];
        else delete baseline[key];
      }
    }
  }
  writeBaseline(environmentId, baseline);
}

/**
 * Keeps this client's personal settings (theme and the client settings the contracts list) in step
 * with the environment it belongs to, so a theme chosen on another machine arrives here and a
 * choice made here reaches the others through that environment's own sync.
 */
export function startPersonalSettingsSync(): () => void {
  if (typeof window === "undefined") return () => undefined;
  let running = false;
  let again = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const run = async () => {
    const environmentId = appAtomRegistry.get(syncEnvironmentAtom);
    if (environmentId === null) {
      appAtomRegistry.set(personalSyncStatusAtom, null);
      return;
    }
    if (running) {
      again = true;
      return;
    }
    running = true;
    try {
      do {
        again = false;
        const current = appAtomRegistry.get(syncEnvironmentAtom);
        if (current !== null) await syncOnce(current);
      } while (again);
    } catch (error) {
      console.warn("[personal-settings] sync failed", error);
    } finally {
      running = false;
    }
  };
  const schedule = () => {
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void run();
    }, LOCAL_CHANGE_DEBOUNCE_MS);
  };

  const unsubscribes = [
    appAtomRegistry.subscribe(syncEnvironmentAtom, schedule),
    appAtomRegistry.subscribe(canSyncAtom, schedule),
    subscribeClientSettings(schedule),
    subscribeRenderedAppearance(schedule),
    subscribeToCustomThemes(schedule),
  ];
  const interval = setInterval(() => void run(), REFRESH_INTERVAL_MS);
  window.addEventListener("focus", schedule);
  schedule();
  return () => {
    for (const unsubscribe of unsubscribes) unsubscribe();
    clearInterval(interval);
    window.removeEventListener("focus", schedule);
    if (timer !== null) clearTimeout(timer);
  };
}
