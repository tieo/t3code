import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  hostFilterAdmits,
  hiddenFromChosen,
  hostFilterShowsProject,
  hideHostsBut,
  hostFilterOptions,
  resolveHostFilter,
  savedHostFilter,
  toggleHostFilter,
  unreachableShownHosts,
} from "./hostFilter.ts";
import type { EnvironmentConnectionSummary } from "./presentation.ts";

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

  it("reads nothing hidden as every host", () => {
    expect(resolveHostFilter([], options)).toEqual([]);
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
    expect(resolveHostFilter(["gone"], options)).toEqual([]);
  });

  it("reads every known host hidden as every host", () => {
    expect(resolveHostFilter(["studio", "desktop", "laptop"], options)).toEqual([]);
  });

  it("keeps an unreachable host shown", () => {
    expect(resolveHostFilter(["studio", "desktop"], options)).toEqual([laptop]);
  });
});

describe("hideHostsBut", () => {
  const options = hostFilterOptions([environment("studio"), environment("desktop")]);

  it("hides every listed host but the shown ones", () => {
    expect(hideHostsBut([studio], [], options)).toEqual([desktop]);
  });

  it("clears the filter when every listed host is shown, or none is", () => {
    expect(hideHostsBut([studio, desktop], [desktop], options)).toEqual([]);
    expect(hideHostsBut([], [desktop], options)).toEqual([]);
  });

  it("keeps hiding a host this client does not list right now", () => {
    expect(hideHostsBut([studio], ["laptop"], options)).toEqual(["laptop", desktop]);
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

describe("toggleHostFilter", () => {
  it("adds and removes one host", () => {
    expect(toggleHostFilter([studio], desktop)).toEqual([studio, desktop]);
    expect(toggleHostFilter([studio, desktop], studio)).toEqual([desktop]);
  });
});

describe("hostFilterAdmits", () => {
  it("admits every host without a choice and only chosen ones with one", () => {
    expect(hostFilterAdmits([], desktop)).toBe(true);
    expect(hostFilterAdmits([studio], desktop)).toBe(false);
    expect(hostFilterAdmits([studio, desktop], desktop)).toBe(true);
  });
});

describe("unreachableShownHosts", () => {
  const options = hostFilterOptions([
    environment("studio"),
    environment("desktop", { connectionState: "reconnecting" }),
    environment("laptop", { connectionState: "offline" }),
  ]);
  const ids = (hosts: ReadonlyArray<{ environmentId: string }>) =>
    hosts.map((option) => option.environmentId);

  it("names every shown host that is not connected while a filter is on", () => {
    expect(ids(unreachableShownHosts([studio, laptop], options, new Set()))).toEqual([laptop]);
  });

  it("names unconnected hosts whose threads are listed when nothing is filtered", () => {
    expect(ids(unreachableShownHosts([], options, new Set([studio, desktop])))).toEqual([desktop]);
    expect(unreachableShownHosts([], options, new Set())).toEqual([]);
  });
});

describe("hostFilterShowsProject", () => {
  it("shows a project with a member on a shown host, and every project without a filter", () => {
    expect(hostFilterShowsProject([studio, laptop], [laptop])).toBe(true);
    expect(hostFilterShowsProject([studio], [laptop])).toBe(false);
    expect(hostFilterShowsProject([studio], [])).toBe(true);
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
      shown: [],
      migrated: null,
    });
  });
});
