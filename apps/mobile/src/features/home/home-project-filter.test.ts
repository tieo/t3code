import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { describe, expect, it } from "vite-plus/test";

import { resolveHomeProjectFilter } from "./home-project-filter";
import { buildHomeProjectScopes } from "./homeThreadList";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";

const env = EnvironmentId.make("env-a");

function project(id: string): EnvironmentProject {
  return {
    environmentId: env,
    id: ProjectId.make(id),
    title: id,
    workspaceRoot: `/workspaces/${id}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-06-01T00:00:00.000Z",
    updatedAt: "2026-06-01T00:00:00.000Z",
  };
}

const projects = [project("alpha"), project("beta"), project("gamma")];
const scopes = buildHomeProjectScopes({
  projects,
  environmentId: null,
  projectGroupingMode: "separate",
});
const keys = scopes.map((scope) => scope.key);

function resolve(input: { hidden?: string[]; toMigrate?: string | null; loaded?: boolean }) {
  return resolveHomeProjectFilter({
    scopes: input.loaded === false ? [] : scopes,
    projects: input.loaded === false ? [] : projects,
    projectGroupingMode: "separate",
    hidden: input.hidden ?? [],
    toMigrate: input.toMigrate ?? null,
  });
}

describe("resolveHomeProjectFilter", () => {
  it("shows every project while none is hidden", () => {
    const filter = resolve({});
    expect(keys).toHaveLength(3);
    expect(filter.shownScopes).toBeNull();
    expect(filter.projectRefs).toBeNull();
  });

  it("shows the projects that are not hidden, and a project added later shows", () => {
    const filter = resolve({ hidden: [keys[0]!] });
    expect(filter.shownScopes?.map((scope) => scope.key)).toEqual([keys[1], keys[2]]);
    expect(filter.projectRefs).toHaveLength(2);
  });

  it("shows nothing, not everything, when every project is hidden", () => {
    const filter = resolve({ hidden: keys });
    expect(filter.shownScopes).toEqual([]);
    expect(filter.projectRefs).toEqual([]);
  });

  it("keeps a hidden project that is not listed", () => {
    expect(resolve({ hidden: ["gone", keys[0]!] }).hiddenKeys).toEqual(["gone", keys[0]]);
  });

  it("turns a single saved project into every other project hidden once projects load", () => {
    const filter = resolve({ toMigrate: keys[1]! });
    expect(filter.hiddenKeys).toEqual([keys[0], keys[2]]);
    expect(filter.migrated).toEqual([keys[0], keys[2]]);
    expect(filter.shownScopes?.map((scope) => scope.key)).toEqual([keys[1]]);
  });

  it("shows every project for a saved project that is gone, and migrates nothing before projects load", () => {
    expect(resolve({ toMigrate: "gone" })).toMatchObject({ shownScopes: null, migrated: [] });
    expect(resolve({ toMigrate: keys[1]!, loaded: false })).toMatchObject({
      shownScopes: null,
      migrated: null,
    });
  });
});

describe("buildHomeProjectScopes", () => {
  it("lists no project when every host is hidden", () => {
    expect(
      buildHomeProjectScopes({
        projects,
        environmentId: null,
        environmentIds: [],
        projectGroupingMode: "separate",
      }),
    ).toEqual([]);
  });
});
