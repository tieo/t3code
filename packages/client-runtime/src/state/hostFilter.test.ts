import { describe, expect, it } from "vite-plus/test";

import {
  hostFilterAdmits,
  hiddenFromChosen,
  hostFilterShowsProject,
  hostFilterOptions,
  resolveHostFilter,
  savedHostFilter,
  showOnlyValue,
  shownValues,
  toggleAllHidden,
  toggleHiddenValue,
  unreachableShownHosts,
} from "./hostFilter.ts";
import type { EnvironmentConnectionSummary } from "./presentation.ts";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";

const environment = (
  id: string,
  overrides: Partial<EnvironmentConnectionSummary> = {},
): EnvironmentConnectionSummary => ({
  environmentId: EnvironmentId.make(id),
  environmentLabel: id,
  displayUrl: `https://${id}`,
  isRelayManaged: false,
  isEnabled: true,
  isPinned: false,
  connectionState: "connected",
  connectionError: null,
  connectionErrorTraceId: null,
  ...overrides,
});

const studio = EnvironmentId.make("studio");
const desktop = EnvironmentId.make("desktop");
const laptop = EnvironmentId.make("laptop");

describe("hostFilterOptions", () => {
  it("lists enabled hosts by label with pinned ones first", () => {
    const options = hostFilterOptions([
      environment("desktop"),
      environment("studio"),
      environment("laptop", { isPinned: true }),
      environment("old", { isEnabled: false }),
    ]);
    expect(options.map((option) => option.environmentId)).toEqual([laptop, desktop, studio]);
  });

  it("keeps an unreachable host pickable with its connection state", () => {
    const options = hostFilterOptions([environment("laptop", { connectionState: "offline" })]);
    expect(options).toEqual([
      { environmentId: laptop, label: "laptop", connectionState: "offline", isPinned: false },
    ]);
  });
});

describe("resolveHostFilter", () => {
  const options = hostFilterOptions([
    environment("studio"),
    environment("desktop"),
    environment("laptop", { connectionState: "offline" }),
  ]);

  it("reads nothing hidden as no filter", () => {
    expect(resolveHostFilter([], options)).toBeNull();
  });

  it("shows every host but the hidden ones", () => {
    expect(resolveHostFilter(["studio"], options)).toEqual([desktop, laptop]);
  });

  it("shows a host added while a host filter is active", () => {
    const before = hostFilterOptions([environment("studio"), environment("desktop")]);
    expect(resolveHostFilter(["desktop"], before)).toEqual([studio]);
    expect(resolveHostFilter(["desktop"], options)).toEqual([laptop, studio]);
  });

  it("ignores a hidden host that is gone", () => {
    expect(resolveHostFilter(["gone"], options)).toBeNull();
  });

  it("shows no host when every known host is hidden", () => {
    expect(resolveHostFilter(["studio", "desktop", "laptop"], options)).toEqual([]);
  });

  it("keeps an unreachable host shown", () => {
    expect(resolveHostFilter(["studio", "desktop"], options)).toEqual([laptop]);
  });
});

describe("hidden value filter", () => {
  const listed = ["alpha", "beta", "gamma"];

  it("hides a shown value and shows a hidden one", () => {
    expect(toggleHiddenValue([], "gamma")).toEqual(["gamma"]);
    expect(toggleHiddenValue(["gamma", "alpha"], "gamma")).toEqual(["alpha"]);
  });

  it("shows only one value, keeping an unlisted hidden value hidden", () => {
    expect(showOnlyValue(["gone"], listed, "beta")).toEqual(["gone", "alpha", "gamma"]);
  });

  it("shows every listed value again when Only hits the one value already shown alone", () => {
    expect(showOnlyValue(["gone", "alpha", "gamma"], listed, "beta")).toEqual(["gone"]);
  });

  it("Only on a hidden value shows it alone", () => {
    expect(showOnlyValue(["alpha", "gamma"], listed, "alpha")).toEqual(["beta", "gamma"]);
  });

  it("hides the whole group when every value is shown, else shows it whole", () => {
    expect(toggleAllHidden(["gone"], listed)).toEqual(["gone", "alpha", "beta", "gamma"]);
    expect(toggleAllHidden(["gone", "alpha"], listed)).toEqual(["gone"]);
    expect(toggleAllHidden(["gone", ...listed], listed)).toEqual(["gone"]);
  });

  it("reads which listed values show, and no filter when none of them is hidden", () => {
    expect(shownValues(listed, ["gone"])).toBeNull();
    expect(shownValues(listed, ["beta"])).toEqual(["alpha", "gamma"]);
    expect(shownValues(listed, listed)).toEqual([]);
  });
});

describe("hiddenFromChosen", () => {
  it("turns a saved choice of hosts into every other known host hidden", () => {
    expect(hiddenFromChosen(["studio"], [studio, desktop, laptop])).toEqual([desktop, laptop]);
  });

  it("keeps no filter as no filter", () => {
    expect(hiddenFromChosen([], [studio, desktop])).toEqual([]);
  });
});

describe("hostFilterAdmits", () => {
  it("admits every host without a filter, only shown ones with one, none when all are hidden", () => {
    expect(hostFilterAdmits(null, desktop)).toBe(true);
    expect(hostFilterAdmits([studio], desktop)).toBe(false);
    expect(hostFilterAdmits([studio, desktop], desktop)).toBe(true);
    expect(hostFilterAdmits([], desktop)).toBe(false);
  });
});

describe("unreachableShownHosts", () => {
  const options = hostFilterOptions([
    environment("studio"),
    environment("desktop", { connectionState: "reconnecting" }),
    environment("laptop", { connectionState: "offline" }),
  ]);
  const ids = (hosts: ReadonlyArray<{ environmentId: EnvironmentId }>) =>
    hosts.map((option) => option.environmentId);

  it("names shown hosts that are not connected once no shown host is, so the list reads as unknown", () => {
    expect(ids(unreachableShownHosts([desktop, laptop], options))).toEqual([desktop, laptop]);
  });

  it("names none while a shown host answers, and none without a filter", () => {
    expect(unreachableShownHosts([studio, laptop], options)).toEqual([]);
    expect(unreachableShownHosts(null, options)).toEqual([]);
  });
});

describe("hostFilterShowsProject", () => {
  it("shows a project with a member on a shown host, and every project without a filter", () => {
    expect(hostFilterShowsProject([studio, laptop], [laptop])).toBe(true);
    expect(hostFilterShowsProject([studio], [laptop])).toBe(false);
    expect(hostFilterShowsProject([studio], null)).toBe(true);
    expect(hostFilterShowsProject([studio], [])).toBe(false);
  });
});

describe("savedHostFilter", () => {
  const options = hostFilterOptions([environment("studio"), environment("desktop")]);

  it("shows an old saved single host until it migrates, then hides every other known host", () => {
    expect(savedHostFilter({ hidden: [], toMigrate: ["studio"] }, options)).toEqual({
      shown: [studio],
      migrated: [desktop],
    });
  });

  it("shows a host added after the migration", () => {
    const { migrated } = savedHostFilter({ hidden: [], toMigrate: ["studio"] }, options);
    const withLaptop = hostFilterOptions([
      environment("studio"),
      environment("desktop"),
      environment("laptop"),
    ]);
    expect(savedHostFilter({ hidden: migrated ?? [], toMigrate: [] }, withLaptop)).toEqual({
      shown: [laptop, studio],
      migrated: null,
    });
  });

  it("waits for the hosts to load before migrating", () => {
    expect(savedHostFilter({ hidden: [], toMigrate: ["studio"] }, [])).toEqual({
      shown: null,
      migrated: null,
    });
  });
});
