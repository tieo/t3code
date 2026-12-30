import { buildHomeProjectScopes } from "@t3tools/client-runtime/state/home-project-scopes";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { describe, expect, it } from "@effect/vitest";

import { resolveHomeProjectFilter } from "./projectFilter.ts";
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
    expect(keys).toHaveLength(3);
    expect(resolve({}).shownScopes).toBeNull();
  });

  it("shows the projects that are not hidden", () => {
    const filter = resolve({ hidden: [keys[0]!] });
    expect(filter.shownScopes?.map((scope) => scope.key)).toEqual([keys[1], keys[2]]);
  });

  it("shows nothing, not everything, when every project is hidden", () => {
    const filter = resolve({ hidden: keys });
    expect(filter.shownScopes).toEqual([]);
    expect(filter.projectRefs).toEqual([]);
  });

  it("turns a single saved project into every other project hidden once projects load", () => {
    const filter = resolve({ toMigrate: keys[1]! });
    expect(filter.migrated).toEqual([keys[0], keys[2]]);
    expect(resolve({ toMigrate: "gone" })).toMatchObject({ shownScopes: null, migrated: [] });
    expect(resolve({ toMigrate: keys[1]!, loaded: false }).migrated).toBeNull();
  });
});
