import { describe, expect, it } from "vite-plus/test";

import type { AppBarMenuItem } from "../../components/ui/AppBar.types";
import { buildHomeListFilterMenuItems } from "./home-list-filter-menu";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";

const alpha = EnvironmentId.make("env-alpha");
const beta = EnvironmentId.make("env-beta");
const gamma = EnvironmentId.make("env-gamma");

function build(input: { hiddenEnvironmentIds?: string[]; hiddenProjectKeys?: string[] }) {
  const changes: { environments: string[][]; projects: string[][] } = {
    environments: [],
    projects: [],
  };
  const items = buildHomeListFilterMenuItems({
    environments: [alpha, beta, gamma].map((environmentId) => ({
      environmentId,
      label: environmentId,
    })),
    projects: [
      { key: "p1", label: "One" },
      { key: "p2", label: "Two" },
    ],
    hiddenEnvironmentIds: input.hiddenEnvironmentIds ?? [],
    hiddenProjectKeys: input.hiddenProjectKeys ?? [],
    onHiddenEnvironmentsChange: (hidden) => changes.environments.push([...hidden]),
    onHiddenProjectsChange: (hidden) => changes.projects.push([...hidden]),
  });
  return { items, changes };
}

function child(items: ReadonlyArray<AppBarMenuItem>, ...path: string[]): AppBarMenuItem {
  let current: ReadonlyArray<AppBarMenuItem> = items;
  let found: AppBarMenuItem | undefined;
  for (const id of path) {
    found = current.find((item) => item.id === id);
    if (found === undefined) throw new Error(`no menu item ${id}`);
    current = "items" in found ? found.items : [];
  }
  return found!;
}

function press(item: AppBarMenuItem) {
  if ("onPress" in item) item.onPress();
  else throw new Error(`${item.id} has no action`);
}

function selected(item: AppBarMenuItem) {
  return "selected" in item ? item.selected : undefined;
}

describe("buildHomeListFilterMenuItems", () => {
  it("shows every value and the all row selected while nothing is hidden", () => {
    const { items } = build({});
    expect(selected(child(items, "environment", "environment:all"))).toBe(true);
    expect(selected(child(items, "environment", `environment:${alpha}`))).toBe(true);
    expect(selected(child(items, "project", "project:p1"))).toBe(true);
  });

  it("hides a shown value on tap and shows a hidden one again", () => {
    const hide = build({});
    press(child(hide.items, "environment", `environment:${beta}`));
    expect(hide.changes.environments).toEqual([[beta]]);

    const show = build({ hiddenEnvironmentIds: [alpha, beta] });
    expect(selected(child(show.items, "environment", `environment:${beta}`))).toBe(false);
    expect(selected(child(show.items, "environment", "environment:all"))).toBe(false);
    press(child(show.items, "environment", `environment:${beta}`));
    expect(show.changes.environments).toEqual([[alpha]]);
  });

  it("shows the whole group from the all row and keeps hidden values it does not list", () => {
    const { items, changes } = build({
      hiddenEnvironmentIds: [alpha, "env-unlisted"],
      hiddenProjectKeys: ["p1", "p2"],
    });
    press(child(items, "environment", "environment:all"));
    press(child(items, "project", "project:all"));
    expect(changes.environments).toEqual([["env-unlisted"]]);
    expect(changes.projects).toEqual([[]]);
  });

  it("keeps the project group out of the menu when no project is listed", () => {
    const items = buildHomeListFilterMenuItems({
      environments: [],
      projects: [],
      hiddenEnvironmentIds: [],
      hiddenProjectKeys: [],
      onHiddenEnvironmentsChange: () => {},
      onHiddenProjectsChange: () => {},
    });
    expect(items.map((item) => item.id)).toEqual(["environment"]);
  });

  it("shows only the chosen value from the Show only submenu", () => {
    const { items, changes } = build({});
    press(child(items, "environment", "environment:only", `environment:only:${beta}`));
    press(child(items, "project", "project:only", "project:only:p2"));
    expect(changes.environments).toEqual([[alpha, gamma]]);
    expect(changes.projects).toEqual([["p1"]]);
  });

  it("shows the whole group when Show only picks the value already shown alone", () => {
    const { items, changes } = build({ hiddenEnvironmentIds: [alpha, gamma] });
    expect(
      selected(child(items, "environment", "environment:only", `environment:only:${beta}`)),
    ).toBe(true);
    press(child(items, "environment", "environment:only", `environment:only:${beta}`));
    expect(changes.environments).toEqual([[]]);
  });

  it("lets every value be hidden", () => {
    const { items, changes } = build({ hiddenProjectKeys: ["p1"] });
    press(child(items, "project", "project:p2"));
    expect(changes.projects).toEqual([["p1", "p2"]]);
  });
});
