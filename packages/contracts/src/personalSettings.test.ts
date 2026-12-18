import { describe, expect, it } from "vite-plus/test";

import { EnvironmentId } from "./baseSchemas.ts";
import {
  clientPersonalSettingsOf,
  isValidPersonalValue,
  mergePersonalSettings,
  PERSONAL_ENVIRONMENT_THEMES_KEY,
  PERSONAL_CLIENT_SETTING_KEYS,
  PERSONAL_SETTINGS_SEED_CLOCK,
  type PersonalSettingsDocument,
  personalClientKey,
  personalServerKey,
  tickPersonalSettingsClock,
} from "./personalSettings.ts";

const server = EnvironmentId.make("server");
const laptop = EnvironmentId.make("laptop");
const chain = personalServerKey("modelChain");

const NOW = 1_000_000;
const step = (model: string) => ({ driver: "claudeAgent", model });
const from = (sender: EnvironmentId, seed: EnvironmentId | null = null) => ({
  nowMs: NOW,
  from: sender,
  seed,
});

const doc = (entries: PersonalSettingsDocument["entries"]): PersonalSettingsDocument => ({
  entries,
});

describe("personal settings merge", () => {
  it("keeps the later edit per key, whichever side it came from", () => {
    const local = doc({
      [chain]: {
        value: [step("a")],
        setAt: tickPersonalSettingsClock(PERSONAL_SETTINGS_SEED_CLOCK, 10),
        by: laptop,
      },
      [personalServerKey("defaultTheme")]: {
        value: "laptop-theme",
        setAt: tickPersonalSettingsClock(PERSONAL_SETTINGS_SEED_CLOCK, 30),
        by: laptop,
      },
    });
    const remote = doc({
      [chain]: {
        value: [step("b"), step("c")],
        setAt: tickPersonalSettingsClock(PERSONAL_SETTINGS_SEED_CLOCK, 20),
        by: server,
      },
      [personalServerKey("defaultTheme")]: {
        value: "server-theme",
        setAt: tickPersonalSettingsClock(PERSONAL_SETTINGS_SEED_CLOCK, 25),
        by: server,
      },
    });
    const merged = mergePersonalSettings(local, remote, from(server));
    // A list is one value: the newer list replaces the older whole.
    expect(merged.document.entries[chain]?.value).toEqual([step("b"), step("c")]);
    expect(merged.document.entries[personalServerKey("defaultTheme")]?.value).toBe("laptop-theme");
    expect(merged.changedKeys).toEqual([chain]);
    // Merging the other way ends in the same document.
    expect(mergePersonalSettings(remote, local, from(laptop)).document).toEqual(merged.document);
  });

  it("breaks a tie between equal readings by environment id, on both sides alike", () => {
    const setAt = tickPersonalSettingsClock(PERSONAL_SETTINGS_SEED_CLOCK, 5);
    const a = doc({ [chain]: { value: [step("laptop")], setAt, by: laptop } });
    const b = doc({ [chain]: { value: [step("server")], setAt, by: server } });
    expect(mergePersonalSettings(a, b, from(server)).document).toEqual(
      mergePersonalSettings(b, a, from(laptop)).document,
    );
    expect(mergePersonalSettings(a, b, from(server)).document.entries[chain]?.value).toEqual([
      step("server"),
    ]);
  });

  it("lets any real edit win over a value seeded before sync", () => {
    const seeded = doc({
      [chain]: { value: [step("seed")], setAt: PERSONAL_SETTINGS_SEED_CLOCK, by: server },
    });
    const edited = doc({
      [chain]: {
        value: [],
        setAt: tickPersonalSettingsClock(PERSONAL_SETTINGS_SEED_CLOCK, 1),
        by: laptop,
      },
    });
    expect(
      mergePersonalSettings(seeded, edited, from(laptop)).document.entries[chain]?.value,
    ).toEqual([]);
  });

  it("drops keys that are not personal, so a peer cannot set this machine's paths or seats", () => {
    const setAt = tickPersonalSettingsClock(PERSONAL_SETTINGS_SEED_CLOCK, 1);
    const merged = mergePersonalSettings(
      doc({}),
      doc({
        "server.worktreesDirectory": { value: "/tmp/elsewhere", setAt, by: server },
        "server.providerInstances": { value: {}, setAt, by: server },
        [personalClientKey("voiceMicrophone" as never)]: {
          value: { kind: "default" },
          setAt,
          by: server,
        },
      }),
      from(server),
    );
    expect(merged.document.entries).toEqual({});
  });

  it("syncs only listed client settings, never ones that name this machine", () => {
    const keys: ReadonlyArray<string> = PERSONAL_CLIENT_SETTING_KEYS;
    expect(keys).toContain("fontSizeInterface");
    for (const machineKey of [
      "voiceMicrophones",
      "browserProfiles",
      "loadBalancingWeights",
      "fontFamilyCode",
      "fontFamilySans",
      "sidebarProjectGroupingOverrides",
      "favorites",
      "providerModelPreferences",
    ]) {
      expect(keys).not.toContain(machineKey);
    }
  });

  it("refuses a reading too far ahead of this machine's clock", () => {
    const ahead = doc({
      [chain]: {
        value: [step("far")],
        setAt: tickPersonalSettingsClock(PERSONAL_SETTINGS_SEED_CLOCK, NOW + 10 * 60_000),
        by: server,
      },
    });
    const merged = mergePersonalSettings(doc({}), ahead, from(server));
    expect(merged.document.entries).toEqual({});
    expect(merged.refused.tooFarAhead).toBe(1);
    // The broken reading from the review: it would win every key forever.
    expect(
      mergePersonalSettings(
        doc({}),
        doc({ [chain]: { value: [step("x")], setAt: "999999999999999.000000", by: server } }),
        from(server),
      ).document.entries,
    ).toEqual({});
  });

  it("refuses a value its setting does not accept", () => {
    const setAt = tickPersonalSettingsClock(PERSONAL_SETTINGS_SEED_CLOCK, 1);
    const merged = mergePersonalSettings(
      doc({}),
      doc({
        [chain]: { value: "not a chain", setAt, by: server },
        [personalServerKey("continueLimitedThreadsDownModelChain")]: {
          value: true,
          setAt,
          by: server,
        },
      }),
      from(server),
    );
    expect(Object.keys(merged.document.entries)).toEqual([
      personalServerKey("continueLimitedThreadsDownModelChain"),
    ]);
    expect(merged.refused.invalid).toBe(1);
  });

  it("takes what agents are told or allowed only from the seed's own edits", () => {
    const setAt = tickPersonalSettingsClock(PERSONAL_SETTINGS_SEED_CLOCK, 1);
    const runtime = personalServerKey("defaultRuntimeMode");
    const fromLaptop = doc({ [runtime]: { value: "full-access", setAt, by: laptop } });
    expect(
      mergePersonalSettings(doc({}), fromLaptop, from(laptop, server)).document.entries,
    ).toEqual({});
    // Passed on by the seed but made elsewhere: still refused.
    expect(
      mergePersonalSettings(doc({}), fromLaptop, from(server, server)).document.entries,
    ).toEqual({});
    const fromSeed = doc({ [runtime]: { value: "full-access", setAt, by: server } });
    expect(
      mergePersonalSettings(doc({}), fromSeed, from(server, server)).document.entries[runtime]
        ?.value,
    ).toBe("full-access");
  });
});

describe("published environment themes", () => {
  const theme = { name: "Neon", appearance: "dark", canvas: "#101010", accent: "#00ff88" };

  it("accepts a record of valid themes and rejects a bad id or theme", () => {
    expect(isValidPersonalValue(PERSONAL_ENVIRONMENT_THEMES_KEY, { neon: theme })).toBe(true);
    expect(isValidPersonalValue(PERSONAL_ENVIRONMENT_THEMES_KEY, {})).toBe(true);
    expect(isValidPersonalValue(PERSONAL_ENVIRONMENT_THEMES_KEY, { Bad_Id: theme })).toBe(false);
    expect(isValidPersonalValue(PERSONAL_ENVIRONMENT_THEMES_KEY, { dark: theme })).toBe(false);
    expect(
      isValidPersonalValue(PERSONAL_ENVIRONMENT_THEMES_KEY, { neon: { ...theme, accent: "red" } }),
    ).toBe(false);
  });

  it("stays between servers", () => {
    const entry = { value: { neon: theme }, setAt: "000001000000000.000000", by: server };
    expect(
      clientPersonalSettingsOf(doc({ [PERSONAL_ENVIRONMENT_THEMES_KEY]: entry })).entries,
    ).toEqual({});
  });
});

describe("personal settings clock", () => {
  it("never goes back, even when the wall clock does", () => {
    const first = tickPersonalSettingsClock(PERSONAL_SETTINGS_SEED_CLOCK, 1_000);
    const second = tickPersonalSettingsClock(first, 1_000);
    const third = tickPersonalSettingsClock(second, 500);
    expect(second > first).toBe(true);
    expect(third > second).toBe(true);
  });

  it("carries a full counter into the next millisecond instead of breaking the reading", () => {
    const full = "000000000001000.999999";
    const next = tickPersonalSettingsClock(full, 0);
    expect(next).toBe("000000000001001.000000");
    expect(next > full).toBe(true);
  });
});
