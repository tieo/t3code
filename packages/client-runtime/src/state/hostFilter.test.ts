import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  hostFilterAdmits,
  hostFilterOptions,
  resolveHostFilter,
  toggleHostFilter,
  unreachableChosenHosts,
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

  it("reads no choice as every host", () => {
    expect(resolveHostFilter([], options)).toEqual([]);
  });

  it("drops a removed host, so its threads leave the filter", () => {
    expect(resolveHostFilter(["desktop", "gone"], options)).toEqual([desktop]);
  });

  it("reads a filter whose every host was removed as every host", () => {
    expect(resolveHostFilter(["gone"], options)).toEqual([]);
  });

  it("keeps an unreachable host chosen", () => {
    expect(resolveHostFilter(["laptop"], options)).toEqual([laptop]);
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

describe("unreachableChosenHosts", () => {
  it("names chosen hosts that are not connected, so their threads read as unknown", () => {
    const options = hostFilterOptions([
      environment("studio"),
      environment("desktop", { connectionState: "reconnecting" }),
      environment("laptop", { connectionState: "offline" }),
    ]);
    expect(
      unreachableChosenHosts([studio, laptop], options).map((option) => option.environmentId),
    ).toEqual([laptop]);
    expect(unreachableChosenHosts([], options)).toEqual([]);
  });
});
