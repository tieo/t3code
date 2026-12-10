import { describe, expect, it } from "vite-plus/test";

import {
  zenOverviewCloseTarget,
  zenOverviewSearchFromUrl,
} from "./zenOverview.logic";

describe("zenOverviewCloseTarget", () => {
  it.each([
    ["opened outside Zen", {}, ["a", "b"], { to: "app" }],
    [
      "opened from a Zen card still waiting",
      { from: "zen", card: "b" },
      ["a", "b"],
      { to: "zen", card: "b" },
    ],
    [
      "opened from a Zen card done since",
      { from: "zen", card: "c" },
      ["a", "b"],
      { to: "zen", card: null },
    ],
    ["opened from Zen with no card", { from: "zen" }, ["a"], { to: "zen", card: null }],
  ] as const)("%s", (_, raw, keys, expected) => {
    expect(zenOverviewCloseTarget(zenOverviewSearchFromUrl(raw), keys)).toEqual(expected);
  });

  it("ignores a search it does not know", () => {
    expect(zenOverviewSearchFromUrl({ from: "elsewhere", card: 3 })).toEqual({});
  });
});
