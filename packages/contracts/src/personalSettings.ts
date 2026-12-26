import * as Schema from "effect/Schema";

import { EnvironmentId } from "./baseSchemas.ts";
import { KeybindingsConfig } from "./keybindings.ts";
import { EnvironmentThemeFile, EnvironmentThemeId } from "./server.ts";
import {
  ClientSettingsSchema,
  type ClientSettings,
  type ServerSettings,
  ServerSettingsPatch,
} from "./settings.ts";

/**
 * Personal settings follow the person across every environment they link, while settings that
 * describe one machine (paths, provider instances and their homes, seats, hardware) stay on it.
 * Server settings sync only when listed here; a new server setting stays on its machine until
 * someone decides it is personal.
 */
export const PERSONAL_SERVER_SETTING_KEYS = [
  // Models
  "favorites",
  "providerModelPreferences",
  "modelChain",
  "continueLimitedThreadsDownModelChain",
  "defaultRuntimeMode",
  "textGenerationModelSelection",
  "sourceControlWriterModelSelection",
  "reviewGuideModelSelection",
  "speechPostProcessingModelSelection",
  "defaultReasoningLevel",
  // Writing and pull requests
  "threadTitleInstructions",
  "branchNamingMode",
  "branchNamePrefix",
  "branchNameInstructions",
  "removeAgentCreditsOnMerge",
  "sourceControlWritingStyle",
  "reviewGuidesEnabled",
  "reviewGuideInstructions",
  "pullRequestMergeMethod",
  // Threads
  "continueThreadsAfterServerUpdate",
  "sidebarAutoSettleAfterDays",
  "sidebarAutoSettleOnMerge",
  "sidebarAutoSettleKeepPullRequests",
  "autoResumeLimitedThreads",
  "moveLimitedThreads",
  "limitWaitForResetMinutes",
  "snoozeLimitedThreads",
  "autoSnoozeWaitingThreads",
  "snoozePresets",
  "snoozeWakeOnRequest",
  "compactIdleThreads",
  "idleCompaction",
  "hiddenThreadTags",
  "hideTaggedThreads",
  "newWorktreesStartFromOrigin",
  "promptSuggestionsEnabled",
  // Appearance an environment hands to its clients
  "defaultTheme",
  "defaultThemeSetAt",
  "defaultAppearance",
  "defaultAppearanceSetAt",
  // Usage display
  "usagePriceOverrides",
  "usageModelAliases",
] as const satisfies ReadonlyArray<keyof ServerSettings>;
export type PersonalServerSettingKey = (typeof PERSONAL_SERVER_SETTING_KEYS)[number];

export type ClientSettingKey = Extract<keyof ClientSettings, string>;

/**
 * Client settings that sync. Listed one by one, like the server's: a setting that names something
 * of one machine (its fonts, its microphones, provider instances, project ids) never leaks.
 */
export const PERSONAL_CLIENT_SETTING_KEYS = [
  "notificationMode",
  "inAppNotificationsEnabled",
  "diffColorScheme",
  "chatWidth",
  "htmlPreviewWidth",
  "effortDisplay",
  "appearanceContrast",
  "panelAnimationDurationMs",
  "browserLinkTarget",
  "browserSearchEngine",
  "browserCustomSearchUrl",
  "confirmQuit",
  "confirmThreadArchive",
  "confirmTerminalClose",
  "confirmThreadDelete",
  "confirmThreadUnpin",
  "diffFilesCollapsed",
  "diffIgnoreWhitespace",
  "diffLayout",
  "environmentIdentificationMode",
  "glassOpacity",
  "fontSizeInterface",
  "fontSizePrompt",
  "fontSizeCode",
  "fontSizeTerminal",
  "fontSmoothing",
  "persistComposerContextStrip",
  "pullRequestLinksOpenInApp",
  "composerRichTextEnabled",
  "sendShortcut",
  "followUpBehavior",
  "sideThreadOpenTarget",
  "proactivePanelsEnabled",
  "showSkillsInSlashMenu",
  "boringSidebarEnabled",
  "boringSidebarMultilineRows",
  "toolCallVisibility",
  "screenReaderAnnouncements",
  "screenReaderWindowTitle",
  "threadDetailsUsageEnabled",
  "threadDetailsItems",
  "threadDetailsOrder",
  "sidebarRowLayout",
  "sidebarWorkingShelfEnabled",
  "sidebarProjectGroupingMode",
  "sidebarProjectSortOrder",
  "sidebarThreadSortOrder",
  "timestampFormat",
  "voiceShortcutMode",
  "readAloud",
  "speechLanguage",
  "speechTranslateToEnglish",
  "speechCustomWords",
  "speechSilenceFiltering",
  "speechStreaming",
  "speechRemoveFillerWords",
  "speechPostProcessingPrompt",
  "speechCorrectionWord",
  "language",
  "snapShotEnabled",
  "snapShotIncludeAccessibility",
  "snapShotShortcut",
  "snapShotPlaySound",
  "snapShotSound",
  "snapShotFlash",
  "snapShotAnimations",
  "wordWrap",
  "mathRenderingEnabled",
] as const satisfies ReadonlyArray<ClientSettingKey>;

/** The client's own theme library and choice, which live outside ClientSettings. */
const PERSONAL_THEME_KEYS = [
  "theme",
  "themeAppearanceMode",
  "customThemes",
  "light",
  "dark",
] as const;

const SERVER_PREFIX = "server.";
const CLIENT_PREFIX = "client.";
const THEME_PREFIX = "theme.";

/** Document keys are namespaced so a client and a server setting of the same name never collide. */
export const personalServerKey = (key: PersonalServerSettingKey) => `${SERVER_PREFIX}${key}`;
export const personalClientKey = (key: ClientSettingKey) => `${CLIENT_PREFIX}${key}`;
const personalThemeKey = (key: (typeof PERSONAL_THEME_KEYS)[number]) => `${THEME_PREFIX}${key}`;

const SERVER_KEY_SET = new Set<string>(PERSONAL_SERVER_SETTING_KEYS);
export const serverSettingOfPersonalKey = (key: string): PersonalServerSettingKey | null => {
  if (key.startsWith(CLIENT_PREFIX) || key.startsWith(THEME_PREFIX)) return null;
  const name = key.slice(SERVER_PREFIX.length);
  return SERVER_KEY_SET.has(name) ? (name as PersonalServerSettingKey) : null;
};

/** The person's own keybinding rules, as an environment's keybindings file holds them. */
export const PERSONAL_KEYBINDINGS_KEY = "keybindings.rules";

/** The themes an environment publishes, by id; the files of its themes directory travel as one value. */
export const PERSONAL_ENVIRONMENT_THEMES_KEY = "environmentThemes.published";

/** A record's key schema is not enforced on decode, so the ids are checked as property names. */
export const PersonalEnvironmentThemes = Schema.Record(Schema.String, EnvironmentThemeFile).check(
  Schema.isPropertyNames(EnvironmentThemeId),
);

const PERSONAL_KEY_SET = new Set<string>([
  PERSONAL_KEYBINDINGS_KEY,
  PERSONAL_ENVIRONMENT_THEMES_KEY,
  ...PERSONAL_SERVER_SETTING_KEYS.map(personalServerKey),
  ...PERSONAL_CLIENT_SETTING_KEYS.map(personalClientKey),
  ...PERSONAL_THEME_KEYS.map(personalThemeKey),
]);
/** A key outside these lists is dropped on receipt, so a peer cannot write machine settings here. */
export const isPersonalSettingKey = (key: string): boolean => PERSONAL_KEY_SET.has(key);

/**
 * Keys that change what agents are told or allowed to do. They sync only from the seed
 * environment's own edits; anywhere else they stay on their machine.
 */
const SEED_ONLY_PERSONAL_KEYS = new Set<string>([
  personalServerKey("defaultRuntimeMode"),
  personalServerKey("threadTitleInstructions"),
  personalServerKey("branchNameInstructions"),
  personalServerKey("reviewGuideInstructions"),
  personalServerKey("sourceControlWritingStyle"),
  personalClientKey("speechPostProcessingPrompt"),
]);
export const isSeedOnlyPersonalKey = (key: string): boolean => SEED_ONLY_PERSONAL_KEYS.has(key);

const EXTRA_VALUE_SCHEMAS: Record<string, Schema.Top> = {
  [PERSONAL_KEYBINDINGS_KEY]: KeybindingsConfig,
  [PERSONAL_ENVIRONMENT_THEMES_KEY]: PersonalEnvironmentThemes,
  [personalThemeKey("light")]: Schema.NullOr(Schema.String.check(Schema.isMaxLength(256))),
  [personalThemeKey("dark")]: Schema.NullOr(Schema.String.check(Schema.isMaxLength(256))),
  [personalThemeKey("theme")]: Schema.String.check(Schema.isMaxLength(256)),
  [personalThemeKey("themeAppearanceMode")]: Schema.Literals(["light", "dark", "system"]),
  [personalThemeKey("customThemes")]: Schema.Array(Schema.Unknown),
};

const valueCheckers = new Map<string, (value: unknown) => boolean>();
/** Whether `value` is what the key's own setting accepts; a value that is not is never merged. */
export const isValidPersonalValue = (key: string, value: unknown): boolean => {
  let check = valueCheckers.get(key);
  if (check === undefined) {
    const server = serverSettingOfPersonalKey(key);
    const client = key.startsWith(CLIENT_PREFIX) ? key.slice(CLIENT_PREFIX.length) : null;
    const field =
      server !== null
        ? ServerSettingsPatch.fields[server]
        : client !== null && Object.hasOwn(ClientSettingsSchema.fields, client)
          ? ClientSettingsSchema.fields[client as ClientSettingKey]
          : EXTRA_VALUE_SCHEMAS[key];
    if (field === undefined) return false;
    const decode = Schema.decodeUnknownOption(
      Schema.Struct({ value: field as Schema.Codec<unknown, unknown> }),
    );
    check = (candidate) => decode({ value: candidate })._tag === "Some";
    valueCheckers.set(key, check);
  }
  return check(value);
};

/** The part of a document a client reads and writes: its own settings and theme, not the server's. */
export const clientPersonalSettingsOf = (document: {
  readonly entries: Readonly<Record<string, PersonalSettingsEntry>>;
}): PersonalSettingsDocument => ({
  entries: Object.fromEntries(
    Object.entries(document.entries).filter(
      ([key]) => key.startsWith(CLIENT_PREFIX) || key.startsWith(THEME_PREFIX),
    ),
  ),
});

/**
 * A hybrid logical clock reading: wall milliseconds and a counter, both zero padded so readings
 * order as strings. The counter orders edits within one millisecond and edits made while this
 * machine's clock is behind one it has already heard from.
 */
export const PersonalSettingsClock = Schema.String.check(Schema.isPattern(/^\d{15}\.\d{6}$/));
export type PersonalSettingsClock = typeof PersonalSettingsClock.Type;

/** Below every real edit: a value a machine had before sync existed, offered until one is made. */
export const PERSONAL_SETTINGS_SEED_CLOCK: PersonalSettingsClock = `${"0".repeat(15)}.${"0".repeat(6)}`;

/**
 * The seed environment's own pre-sync values: above every other machine's, below every real edit,
 * so the chosen machine's settings fill the others on first sync.
 */
export const PERSONAL_SETTINGS_PRIMARY_SEED_CLOCK: PersonalSettingsClock = `${"0".repeat(15)}.${"0".repeat(5)}1`;

const MAX_CLOCK_COUNTER = 999_999;

const formatClock = (wallMs: number, counter: number): PersonalSettingsClock =>
  `${String(wallMs).padStart(15, "0")}.${String(counter).padStart(6, "0")}`;

const parseClock = (clock: PersonalSettingsClock) => {
  const [wall = "0", counter = "0"] = clock.split(".");
  return { wallMs: Number(wall), counter: Number(counter) };
};

/** The next reading after every one this machine has made or heard. */
export const tickPersonalSettingsClock = (
  latest: PersonalSettingsClock,
  nowMs: number,
): PersonalSettingsClock => {
  const previous = parseClock(latest);
  if (nowMs > previous.wallMs) return formatClock(nowMs, 0);
  return previous.counter >= MAX_CLOCK_COUNTER
    ? formatClock(previous.wallMs + 1, 0)
    : formatClock(previous.wallMs, previous.counter + 1);
};

/** How far ahead of this machine's clock a peer's reading may be; beyond it the entry is refused. */
const MAX_PERSONAL_CLOCK_AHEAD_MS = 5 * 60_000;

const personalClockWallMs = (clock: PersonalSettingsClock): number => parseClock(clock).wallMs;

export const PersonalSettingsEntry = Schema.Struct({
  value: Schema.Unknown,
  setAt: PersonalSettingsClock,
  /** The environment the edit was made on; it breaks ties between equal readings. */
  by: EnvironmentId,
});
export type PersonalSettingsEntry = typeof PersonalSettingsEntry.Type;

export const PersonalSettingsDocument = Schema.Struct({
  entries: Schema.Record(Schema.String, PersonalSettingsEntry),
});
export type PersonalSettingsDocument = typeof PersonalSettingsDocument.Type;

/** The conflict rule: per key, the later reading wins, and on equal readings the larger environment id. */
const personalEntryIsNewer = (
  candidate: PersonalSettingsEntry,
  current: PersonalSettingsEntry | undefined,
): boolean => {
  if (current === undefined) return true;
  if (candidate.setAt !== current.setAt) return candidate.setAt > current.setAt;
  return candidate.by > current.by;
};

/** What a merge refused, so the caller can say why once. */
export interface PersonalSettingsRefusals {
  readonly tooFarAhead: number;
  readonly invalid: number;
  readonly seedOnly: number;
}

/**
 * Merges a peer's document into this one, key by key. A list or object is one value: the newer
 * one replaces the older whole, so two machines' edits never interleave into a list neither made.
 * Refused: keys that are not personal, values their setting does not accept, readings too far
 * ahead of this machine's clock, and seed-only keys unless the seed sent its own edit.
 */
export const mergePersonalSettings = (
  local: PersonalSettingsDocument,
  remote: PersonalSettingsDocument,
  context: {
    readonly nowMs: number;
    /** The environment the document came from, as bound to its link; null when it is not known. */
    readonly from: EnvironmentId | null;
    readonly seed: EnvironmentId | null;
  },
): {
  readonly document: PersonalSettingsDocument;
  readonly changedKeys: ReadonlyArray<string>;
  readonly refused: PersonalSettingsRefusals;
} => {
  const entries: Record<string, PersonalSettingsEntry> = { ...local.entries };
  const changedKeys: string[] = [];
  let tooFarAhead = 0;
  let invalid = 0;
  let seedOnly = 0;
  for (const [key, entry] of Object.entries<PersonalSettingsEntry>(remote.entries)) {
    if (!isPersonalSettingKey(key)) continue;
    if (!personalEntryIsNewer(entry, entries[key])) continue;
    if (personalClockWallMs(entry.setAt) > context.nowMs + MAX_PERSONAL_CLOCK_AHEAD_MS) {
      tooFarAhead += 1;
      continue;
    }
    if (
      isSeedOnlyPersonalKey(key) &&
      (context.seed === null || context.from !== context.seed || entry.by !== context.seed)
    ) {
      seedOnly += 1;
      continue;
    }
    if (!isValidPersonalValue(key, entry.value)) {
      invalid += 1;
      continue;
    }
    entries[key] = entry;
    changedKeys.push(key);
  }
  return { document: { entries }, changedKeys, refused: { tooFarAhead, invalid, seedOnly } };
};

/** The latest reading in a document, so a machine's clock never runs behind what it has heard. */
export const latestPersonalSettingsClock = (
  document: PersonalSettingsDocument,
): PersonalSettingsClock => {
  let latest = PERSONAL_SETTINGS_SEED_CLOCK;
  for (const entry of Object.values<PersonalSettingsEntry>(document.entries)) {
    if (entry.setAt > latest) latest = entry.setAt;
  }
  return latest;
};

/**
 * Where an environment that links here with full access sends its personal settings to merge.
 * It applies the merged reply only from its configured seed, so a machine it links to cannot
 * change its settings unless it chose that machine.
 */
export const PERSONAL_SETTINGS_SYNC_ROUTE = "/api/links/personal-settings";

/**
 * The most a document exchange may carry either way. Holds the published themes, which the
 * server caps at 2 MiB in total (`MAX_THEME_TOTAL_BYTES`).
 */
export const PERSONAL_SETTINGS_MAX_BYTES = 2 * 1024 * 1024;

export const PersonalSettingsSyncRequest = Schema.Struct({
  document: PersonalSettingsDocument,
});
export type PersonalSettingsSyncRequest = typeof PersonalSettingsSyncRequest.Type;

export const PersonalSettingsSyncResponse = Schema.Struct({
  document: PersonalSettingsDocument,
});
export type PersonalSettingsSyncResponse = typeof PersonalSettingsSyncResponse.Type;
