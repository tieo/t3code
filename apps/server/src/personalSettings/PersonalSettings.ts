import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { DEFAULT_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { fromJsonStringPretty, fromLenientJson } from "@t3tools/shared/schemaJson";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as EnvironmentTheme from "../environmentTheme.ts";
import * as Keybindings from "../keybindings.ts";
import * as ServerSettingsModule from "../serverSettings.ts";
import { PersonalSettingsAdapter } from "./PersonalSettingsAdapter.ts";
import {
  DEFAULT_SERVER_SETTINGS,
  type ServerSettings,
  ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  isPersonalSettingKey,
  PERSONAL_ENVIRONMENT_THEMES_KEY,
  PERSONAL_KEYBINDINGS_KEY,
  PersonalEnvironmentThemes,
  isSeedOnlyPersonalKey,
  isValidPersonalValue,
  latestPersonalSettingsClock,
  mergePersonalSettings,
  PERSONAL_SERVER_SETTING_KEYS,
  PERSONAL_SETTINGS_PRIMARY_SEED_CLOCK,
  PERSONAL_SETTINGS_SEED_CLOCK,
  type PersonalServerSettingKey,
  type PersonalSettingsDocument,
  type PersonalSettingsEntry,
  PersonalSettingsEntry as PersonalSettingsEntrySchema,
  type PersonalSettingsRefusals,
  personalServerKey,
  serverSettingOfPersonalKey,
  tickPersonalSettingsClock,
} from "@t3tools/contracts/personalSettings";
import { KeybindingsConfig } from "@t3tools/contracts/keybindings";

export class PersonalSettingsError extends Schema.TaggedError<PersonalSettingsError>()(
  "PersonalSettingsError",
  { operation: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Personal settings could not ${this.operation}.`;
  }
}

/**
 * This environment's copy of the person's settings: every personal key with the value last set
 * anywhere, when, and where. Local edits are stamped as they land in the server settings; a
 * document merged in from a trusted environment applies what this machine can use.
 */
export class PersonalSettings extends Context.Service<
  PersonalSettings,
  {
    readonly document: Effect.Effect<PersonalSettingsDocument>;
    /** The environment whose replies and seed-only keys this one trusts, from its settings. */
    readonly seed: Effect.Effect<EnvironmentId | null>;
    /**
     * Merges a trusted environment's document, applies what changed here, and returns the result.
     * `from` is the environment that sent it, as its link was approved; null when unknown.
     */
    readonly merge: (
      remote: PersonalSettingsDocument,
      from: EnvironmentId | null,
    ) => Effect.Effect<PersonalSettingsDocument, PersonalSettingsError>;
    /** Stamps edits a client made to its own personal settings (appearance, composer, voice). */
    readonly recordClientEdits: (
      values: Readonly<Record<string, unknown>>,
    ) => Effect.Effect<PersonalSettingsDocument, PersonalSettingsError>;
    /** Every change to the document, local or merged. */
    readonly changes: Stream.Stream<PersonalSettingsDocument>;
  }
>()("t3/personalSettings/PersonalSettings") {}

/** Structural equality for decoded settings values, which hold only JSON data. */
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

/**
 * The file keeps, beside the document, the value each personal server setting last had here as
 * this service saw it. A local edit is a value that differs from it, so a restart, a crash
 * between applying and saving, or a value this machine could not apply is never taken for one.
 */
const PersonalSettingsFile = Schema.Struct({
  entries: Schema.Record(Schema.String, PersonalSettingsEntrySchema),
  applied: Schema.Record(Schema.String, Schema.Unknown).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
});
type PersonalSettingsFile = typeof PersonalSettingsFile.Type;
const EMPTY_FILE: PersonalSettingsFile = { entries: {}, applied: {} };

const decodeFile = Schema.decodeUnknownEffect(Schema.fromJsonString(PersonalSettingsFile));
const encodeFile = Schema.encodeEffect(fromJsonStringPretty(PersonalSettingsFile));
const decodePatch = Schema.decodeUnknownEffect(ServerSettingsPatch);
const decodeSyncedRules = Schema.decodeUnknownOption(KeybindingsConfig);
const decodeSyncedThemes = Schema.decodeUnknownOption(PersonalEnvironmentThemes);
const decodeRules = Schema.decodeUnknownEffect(fromLenientJson(KeybindingsConfig));

const refusedAny = (refused: PersonalSettingsRefusals) =>
  refused.tooFarAhead + refused.invalid + refused.seedOnly > 0;

const SERVER_KEY_SET = new Set<string>(PERSONAL_SERVER_SETTING_KEYS);

/** Keys a newer list no longer names stay on no machine: they are dropped when the file loads. */
const withoutUnlistedKeys = (file: PersonalSettingsFile): PersonalSettingsFile => ({
  entries: Object.fromEntries(
    Object.entries(file.entries).filter(([key]) => isPersonalSettingKey(key)),
  ),
  applied: Object.fromEntries(
    Object.entries(file.applied).filter(
      ([key]) =>
        SERVER_KEY_SET.has(key) ||
        key === PERSONAL_KEYBINDINGS_KEY ||
        key === PERSONAL_ENVIRONMENT_THEMES_KEY,
    ),
  ),
});

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const settings = yield* ServerSettingsModule.ServerSettingsService;
  const adapter = yield* PersonalSettingsAdapter;
  const environmentId = yield* (yield* ServerEnvironment.ServerEnvironment).getEnvironmentId;
  const filePath = path.join(path.dirname(config.settingsPath), "personal-settings.json");
  const lock = yield* Semaphore.make(1);
  const published = yield* PubSub.unbounded<PersonalSettingsDocument>();
  // Optional: a server built without keybindings syncs everything else.
  const keybindings = yield* Effect.serviceOption(Keybindings.Keybindings);
  // Optional the same way: published themes ride along where the service exists.
  const environmentTheme = yield* Effect.serviceOption(EnvironmentTheme.EnvironmentThemeService);

  /** The keybinding rules the file holds; None while it cannot be read as rules. */
  const readRules = fs.readFileString(config.keybindingsConfigPath).pipe(
    Effect.flatMap(decodeRules),
    Effect.asSome,
    Effect.catchTags({
      PlatformError: (error) =>
        Effect.succeed(error.reason._tag === "NotFound" ? Option.some([]) : Option.none()),
    }),
    Effect.orElseSucceed(() => Option.none<ReadonlyArray<unknown>>()),
  );
  const loaded = yield* fs.readFileString(filePath).pipe(
    Effect.flatMap(decodeFile),
    Effect.catchTags({
      PlatformError: (error) =>
        error.reason._tag === "NotFound" ? Effect.succeed(EMPTY_FILE) : Effect.fail(error),
    }),
    Effect.catch((cause) =>
      Effect.logWarning("Personal settings file is unreadable; starting from what is set here.", {
        filePath,
        cause,
      }).pipe(Effect.as(EMPTY_FILE)),
    ),
  );
  const state = yield* Ref.make<PersonalSettingsFile>(withoutUnlistedKeys(loaded));
  let clock = latestPersonalSettingsClock(loaded);
  const tick = Clock.currentTimeMillis.pipe(
    Effect.map((now) => {
      clock = tickPersonalSettingsClock(clock, now);
      return clock;
    }),
  );
  const seed = settings.getSettings.pipe(
    Effect.map((current) => current.personalSettingsSeedEnvironmentId),
    Effect.orElseSucceed(() => null),
  );

  const persist = (file: PersonalSettingsFile) =>
    encodeFile(file).pipe(
      Effect.flatMap((contents) => writeFileStringAtomically({ filePath, contents })),
      Effect.mapError((cause) => new PersonalSettingsError({ operation: "be saved", cause })),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );

  /** Saves the file, and tells the sync loop when the document itself changed. */
  const save = (file: PersonalSettingsFile, documentChanged: boolean) =>
    Ref.set(state, file).pipe(
      Effect.andThen(persist(file)),
      Effect.andThen(
        documentChanged ? PubSub.publish(published, { entries: file.entries }) : Effect.void,
      ),
    );

  const syncedLocalValue = (
    key: PersonalServerSettingKey,
    entries: PersonalSettingsFile["entries"],
    current: ServerSettings,
  ) => {
    const entry = entries[personalServerKey(key)];
    return entry === undefined ? undefined : adapter.toLocal(key, entry.value, current);
  };

  /**
   * Reads local edits off the server settings. A value that differs from the one last seen here
   * and from what sync gave this machine is an edit; it is stamped unless the key is seed-only and
   * this is not the seed. The first time a key is seen, a value that is not the default is offered
   * as a seed, which loses to any real edit, and the seed environment's seeds beat everyone else's.
   */
  const observeLocal = Effect.fn("PersonalSettings.observeLocal")(function* (
    current: ServerSettings,
  ) {
    const file = yield* Ref.get(state);
    const entries: Record<string, PersonalSettingsEntry> = { ...file.entries };
    const applied: Record<string, unknown> = { ...file.applied };
    const isSeed = current.personalSettingsSeedEnvironmentId === environmentId;
    let documentChanged = false;
    let appliedChanged = false;
    for (const key of PERSONAL_SERVER_SETTING_KEYS) {
      const localValue = current[key];
      const known = Object.hasOwn(applied, key);
      if (known && personalValuesEqual(localValue, applied[key])) continue;
      applied[key] = localValue;
      appliedChanged = true;
      const documentKey = personalServerKey(key);
      if (isSeedOnlyPersonalKey(documentKey) && !isSeed) continue;
      const synced = syncedLocalValue(key, entries, current);
      if (synced?.apply === true && personalValuesEqual(localValue, synced.value)) continue;
      if (!known) {
        if (entries[documentKey] !== undefined) continue;
        if (personalValuesEqual(localValue, DEFAULT_SERVER_SETTINGS[key])) continue;
        entries[documentKey] = {
          value: localValue,
          setAt: isSeed ? PERSONAL_SETTINGS_PRIMARY_SEED_CLOCK : PERSONAL_SETTINGS_SEED_CLOCK,
          by: environmentId,
        };
      } else {
        entries[documentKey] = {
          value: adapter.fromLocal(key, localValue, entries[documentKey]?.value, current),
          setAt: yield* tick,
          by: environmentId,
        };
      }
      documentChanged = true;
    }
    if (documentChanged || appliedChanged) yield* save({ entries, applied }, documentChanged);
  });

  /** Reads a local edit off the keybindings file, as `observeLocal` does for server settings. */
  const observeKeybindings = Effect.fn("PersonalSettings.observeKeybindings")(function* () {
    const rules = yield* readRules;
    if (Option.isNone(rules)) return;
    const file = yield* Ref.get(state);
    const known = Object.hasOwn(file.applied, PERSONAL_KEYBINDINGS_KEY);
    if (known && personalValuesEqual(rules.value, file.applied[PERSONAL_KEYBINDINGS_KEY])) return;
    const applied = { ...file.applied, [PERSONAL_KEYBINDINGS_KEY]: rules.value };
    const entries: Record<string, PersonalSettingsEntry> = { ...file.entries };
    const entry = entries[PERSONAL_KEYBINDINGS_KEY];
    const isSeed = (yield* seed) === environmentId;
    if (entry !== undefined && personalValuesEqual(rules.value, entry.value)) {
      return yield* save({ entries, applied }, false);
    }
    if (!known) {
      if (
        entry !== undefined ||
        rules.value.length === 0 ||
        personalValuesEqual(rules.value, DEFAULT_KEYBINDINGS)
      )
        return yield* save({ entries, applied }, false);
      entries[PERSONAL_KEYBINDINGS_KEY] = {
        value: rules.value,
        setAt: isSeed ? PERSONAL_SETTINGS_PRIMARY_SEED_CLOCK : PERSONAL_SETTINGS_SEED_CLOCK,
        by: environmentId,
      };
    } else {
      entries[PERSONAL_KEYBINDINGS_KEY] = {
        value: rules.value,
        setAt: yield* tick,
        by: environmentId,
      };
    }
    yield* save({ entries, applied }, true);
  });

  /** Reads a local edit off the published theme files, as `observeKeybindings` does for rules. */
  const observeEnvironmentThemes = Effect.fn("PersonalSettings.observeEnvironmentThemes")(
    function* () {
      if (Option.isNone(environmentTheme)) return;
      const themes = yield* environmentTheme.value.readSyncedThemes;
      const file = yield* Ref.get(state);
      const known = Object.hasOwn(file.applied, PERSONAL_ENVIRONMENT_THEMES_KEY);
      if (known && personalValuesEqual(themes, file.applied[PERSONAL_ENVIRONMENT_THEMES_KEY])) {
        return;
      }
      const applied = { ...file.applied, [PERSONAL_ENVIRONMENT_THEMES_KEY]: themes };
      const entries: Record<string, PersonalSettingsEntry> = { ...file.entries };
      const entry = entries[PERSONAL_ENVIRONMENT_THEMES_KEY];
      if (entry !== undefined && personalValuesEqual(themes, entry.value)) {
        return yield* save({ entries, applied }, false);
      }
      if (!known) {
        // An empty directory is no edit: stamping it would erase a peer's themes.
        if (entry !== undefined || Object.keys(themes).length === 0) {
          return yield* save({ entries, applied }, false);
        }
        const isSeed = (yield* seed) === environmentId;
        entries[PERSONAL_ENVIRONMENT_THEMES_KEY] = {
          value: themes,
          setAt: isSeed ? PERSONAL_SETTINGS_PRIMARY_SEED_CLOCK : PERSONAL_SETTINGS_SEED_CLOCK,
          by: environmentId,
        };
      } else {
        entries[PERSONAL_ENVIRONMENT_THEMES_KEY] = {
          value: themes,
          setAt: yield* tick,
          by: environmentId,
        };
      }
      yield* save({ entries, applied }, true);
    },
  );

  /**
   * Applies each changed server key this machine can use, one at a time, so a value this server
   * does not accept keeps its own without holding back the others. Settings are written before
   * the file, so a crash between the two leaves a value that matches the document, not an edit.
   */
  const applyChanged = Effect.fn("PersonalSettings.applyChanged")(function* (
    entries: PersonalSettingsFile["entries"],
    keys: ReadonlyArray<string>,
    applied: Record<string, unknown>,
  ) {
    // Theme files first: the default theme a server key selects must already exist here.
    const ordered = keys.toSorted(
      (a, b) =>
        Number(b === PERSONAL_ENVIRONMENT_THEMES_KEY) -
        Number(a === PERSONAL_ENVIRONMENT_THEMES_KEY),
    );
    // The baseline a synced write must still match: the last applied value, or, before the
    // watcher first seeds one (or after it seeded the empty startup state), the file as this
    // merge read it. Without the fallback a merge landing before seeding never applies.
    const baselineFor = (documentKey: string, fallback: unknown): unknown => {
      const value = applied[documentKey];
      const empty =
        value === undefined ||
        (Array.isArray(value) && value.length === 0) ||
        (typeof value === "object" &&
          value !== null &&
          !Array.isArray(value) &&
          Object.keys(value).length === 0);
      return empty ? fallback : value;
    };
    for (const documentKey of ordered) {
      if (documentKey === PERSONAL_ENVIRONMENT_THEMES_KEY && Option.isSome(environmentTheme)) {
        const value = entries[documentKey]?.value;
        if (value === undefined) continue;
        if (personalValuesEqual(applied[documentKey], value)) continue;
        const decoded = decodeSyncedThemes(value);
        if (Option.isNone(decoded)) continue;
        const currentThemes = yield* environmentTheme.value.readSyncedThemes;
        const baseline = baselineFor(documentKey, currentThemes);
        const written = yield* environmentTheme.value
          .replaceSyncedThemes(decoded.value, (current) => personalValuesEqual(current, baseline))
          .pipe(Effect.result);
        if (written._tag === "Success") {
          if (written.success) applied[documentKey] = value;
        } else {
          yield* Effect.logWarning("Synced themes could not be written; kept this machine's.", {
            cause: written.failure,
          });
        }
        continue;
      }
      if (documentKey === PERSONAL_KEYBINDINGS_KEY && Option.isSome(keybindings)) {
        const rules = yield* readRules;
        const value = entries[documentKey]?.value;
        if (Option.isNone(rules) || value === undefined) continue;
        if (personalValuesEqual(rules.value, value)) {
          applied[documentKey] = value;
          continue;
        }
        const decoded = decodeSyncedRules(value);
        if (Option.isNone(decoded)) continue;
        const baseline = baselineFor(documentKey, rules.value);
        const written = yield* keybindings.value
          .replaceSyncedRules(decoded.value, (current) => personalValuesEqual(current, baseline))
          .pipe(Effect.result);
        if (written._tag === "Success") {
          if (written.success) applied[documentKey] = value;
        } else {
          yield* Effect.logWarning(
            "Synced keybindings could not be written; kept this machine's.",
            {
              cause: written.failure,
            },
          );
        }
        continue;
      }
      const key = serverSettingOfPersonalKey(documentKey);
      if (key === null) continue;
      const current = yield* settings.getSettings;
      const synced = syncedLocalValue(key, entries, current);
      if (synced?.apply !== true || personalValuesEqual(current[key], synced.value)) continue;
      const seen = current[key];
      // Written only if nobody changed the key since it was read; an edit made meanwhile wins and
      // is stamped as the local edit it is.
      const outcome = yield* decodePatch({ [key]: synced.value }).pipe(
        Effect.flatMap((patch) =>
          settings.updateSettingsIf(patch, (latest) => personalValuesEqual(latest[key], seen)),
        ),
        Effect.result,
      );
      if (outcome._tag === "Success") {
        if (Option.isSome(outcome.success)) applied[key] = synced.value;
      } else {
        yield* Effect.logWarning(
          "A synced personal setting does not fit this server; kept its own.",
          {
            key,
            cause: outcome.failure,
          },
        );
      }
    }
  });

  const lastRefusals = new Map<EnvironmentId | null, string>();
  const merge: PersonalSettings["Service"]["merge"] = (remote, from) =>
    lock
      .withPermits(1)(
        Effect.gen(function* () {
          const file = yield* Ref.get(state);
          const merged = mergePersonalSettings({ entries: file.entries }, remote, {
            nowMs: yield* Clock.currentTimeMillis,
            // A link names its environment itself, and every peer can read this one's id from
            // its descriptor, so a sender can never be taken for this environment.
            from: from === environmentId ? null : from,
            seed: yield* seed,
          });
          const { tooFarAhead, invalid, seedOnly } = merged.refused;
          const refusals = `${tooFarAhead}/${invalid}/${seedOnly}`;
          if (refusedAny(merged.refused) && lastRefusals.get(from) !== refusals) {
            yield* Effect.logWarning(
              "Personal settings refused some values from a linked environment.",
              {
                from,
                ...merged.refused,
              },
            );
          }
          lastRefusals.set(from, refusals);
          const latest = latestPersonalSettingsClock(merged.document);
          if (latest > clock) clock = latest;
          if (merged.changedKeys.length === 0) return merged.document;
          const applied: Record<string, unknown> = { ...file.applied };
          yield* Ref.set(state, { entries: merged.document.entries, applied });
          yield* applyChanged(merged.document.entries, merged.changedKeys, applied);
          yield* save({ entries: merged.document.entries, applied }, true);
          return merged.document;
        }),
      )
      .pipe(
        Effect.mapError((cause) => new PersonalSettingsError({ operation: "be merged", cause })),
      );

  const recordClientEdits: PersonalSettings["Service"]["recordClientEdits"] = (values) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        const file = yield* Ref.get(state);
        const entries: Record<string, PersonalSettingsEntry> = { ...file.entries };
        const isSeed = (yield* seed) === environmentId;
        let changed = false;
        for (const [key, value] of Object.entries(values)) {
          if (
            key === PERSONAL_KEYBINDINGS_KEY ||
            key === PERSONAL_ENVIRONMENT_THEMES_KEY ||
            !isPersonalSettingKey(key) ||
            serverSettingOfPersonalKey(key) !== null
          )
            continue;
          if (isSeedOnlyPersonalKey(key) && !isSeed) continue;
          if (!isValidPersonalValue(key, value)) continue;
          if (personalValuesEqual(entries[key]?.value, value)) continue;
          entries[key] = { value, setAt: yield* tick, by: environmentId };
          changed = true;
        }
        if (!changed) return { entries: file.entries };
        yield* save({ entries, applied: file.applied }, true);
        return { entries };
      }),
    );

  const changesBeforeStart = yield* settings.subscribeChanges;
  // Reads the settings as they are now: an event queued behind a merge holds a value from before
  // the merge applied the rest of its keys, which would look like an edit back to the old values.
  const observe = () =>
    lock
      .withPermits(1)(settings.getSettings.pipe(Effect.flatMap(observeLocal)))
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("Personal settings missed a local edit.", { error }),
        ),
      );
  yield* observe();
  const observeRules = () =>
    lock
      .withPermits(1)(observeKeybindings())
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("Personal settings missed a keybindings edit.", { error }),
        ),
      );
  if (Option.isSome(keybindings)) {
    const rulesChanges = yield* keybindings.value.subscribeChanges;
    yield* keybindings.value.start.pipe(
      Effect.catch((error) => Effect.logWarning("Keybindings unavailable for sync.", { error })),
    );
    yield* observeRules();
    yield* rulesChanges.pipe(
      Stream.runForEach(() => observeRules()),
      Effect.forkScoped,
    );
  }
  const observeThemes = () =>
    lock
      .withPermits(1)(observeEnvironmentThemes())
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("Personal settings missed a theme edit.", { error }),
        ),
      );
  if (Option.isSome(environmentTheme)) {
    const themeChanges = environmentTheme.value.streamChanges;
    yield* observeThemes();
    yield* themeChanges.pipe(
      Stream.runForEach(() => observeThemes()),
      Effect.forkScoped,
    );
  }
  // Finishes a merge a restart cut short: a synced value saved but not yet applied here.
  yield* lock
    .withPermits(1)(
      Effect.gen(function* () {
        const file = yield* Ref.get(state);
        const applied: Record<string, unknown> = { ...file.applied };
        yield* applyChanged(file.entries, Object.keys(file.entries), applied);
        yield* save({ entries: file.entries, applied }, false);
      }),
    )
    .pipe(
      Effect.catch((error) =>
        Effect.logWarning("Personal settings could not apply what they hold.", { error }),
      ),
    );
  yield* changesBeforeStart.pipe(
    Stream.runForEach(() => observe()),
    Effect.forkScoped,
  );

  return PersonalSettings.of({
    document: Ref.get(state).pipe(Effect.map((file) => ({ entries: file.entries }))),
    seed,
    merge,
    recordClientEdits,
    changes: Stream.fromPubSub(published),
  });
});

export const layer = Layer.effect(PersonalSettings, make);
