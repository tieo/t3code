import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";
import {
  buildPhysicalToLogicalProjectKeyMap,
  buildSidebarProjectPickerEntries,
  buildSidebarProjectSnapshots,
  filterSidebarProjectScopeKeysByEnvironment,
  resolveSidebarProjectScope,
} from "./sidebarProjectGrouping";
import type { Project } from "./types";

const primaryEnvironmentId = EnvironmentId.make("env-primary");
const remoteEnvironmentId = EnvironmentId.make("env-remote");
const repositoryIdentity = {
  canonicalKey: "github.com/example/shared-repo",
  locator: {
    source: "git-remote" as const,
    remoteName: "origin",
    remoteUrl: "https://github.com/example/shared-repo.git",
  },
};
const defaultGroupingSettings = {
  sidebarProjectGroupingMode: "repository" as const,
  sidebarProjectGroupingOverrides: {},
};

function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: ProjectId.make("project-1"),
    environmentId: primaryEnvironmentId,
    title: "shared-repo",
    workspaceRoot: "/tmp/shared-repo",
    repositoryIdentity: null,
    defaultModelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5-codex",
    },
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
    ...overrides,
  };
}

describe("environment grouping", () => {
  it("reuses a grouping index only for the same project snapshot and grouping inputs", () => {
    const projects = [
      makeProject({ repositoryIdentity }),
      makeProject({ repositoryIdentity, environmentId: remoteEnvironmentId }),
    ];
    const input = { projects, settings: defaultGroupingSettings, primaryEnvironmentId };
    const initial = buildPhysicalToLogicalProjectKeyMap(input);
    expect(new Set(initial.values()).size).toBe(1);
    expect(buildPhysicalToLogicalProjectKeyMap({ ...input, settings: { ...input.settings } })).toBe(
      initial,
    );
    const split = buildPhysicalToLogicalProjectKeyMap({
      ...input,
      settings: { ...input.settings, sidebarProjectGroupingMode: "separate" },
    });
    expect(new Set(split.values()).size).toBe(2);
    expect(
      buildPhysicalToLogicalProjectKeyMap({ ...input, projects: projects.slice(0, 1) }).size,
    ).toBe(1);
    const current = buildPhysicalToLogicalProjectKeyMap(input);
    const differentOptions = {
      ...input,
      settings: { ...input.settings, sidebarProjectGroupingOverrides: {} },
    };
    const changed = buildPhysicalToLogicalProjectKeyMap(differentOptions);
    expect(changed).not.toBe(current);
    expect(
      buildPhysicalToLogicalProjectKeyMap({ ...differentOptions, primaryEnvironmentId: null }),
    ).not.toBe(changed);
  });

  it("keeps the project when switching hosts through an empty selection", () => {
    const input = {
      projects: [
        makeProject({ repositoryIdentity }),
        makeProject({ environmentId: remoteEnvironmentId, repositoryIdentity }),
      ],
      settings: defaultGroupingSettings,
      primaryEnvironmentId,
      resolveEnvironmentLabel: () => null,
    };
    const environmentIds = [primaryEnvironmentId, remoteEnvironmentId];
    const groups = buildSidebarProjectSnapshots({
      ...input,
      excludedEnvironmentIds: new Set([remoteEnvironmentId]),
    });
    const keys = [groups[0]!.projectKey];
    const change = { groups, keys, environmentIds, settings: defaultGroupingSettings };
    expect(
      filterSidebarProjectScopeKeysByEnvironment({
        ...change,
        excludedEnvironmentIds: new Set([primaryEnvironmentId]),
      }),
    ).toEqual([]);
    const empty = new Set(environmentIds);
    const saved = filterSidebarProjectScopeKeysByEnvironment({
      ...change,
      excludedEnvironmentIds: empty,
    });
    expect(saved).toEqual(keys);
    const hidden = buildSidebarProjectSnapshots({ ...input, excludedEnvironmentIds: empty });
    const remoteOnly = new Set([primaryEnvironmentId]);
    const restored = filterSidebarProjectScopeKeysByEnvironment({
      ...change,
      groups: hidden,
      keys: saved,
      excludedEnvironmentIds: remoteOnly,
    });
    const scope = resolveSidebarProjectScope({
      groups: buildSidebarProjectSnapshots({
        ...input,
        projects: [
          ...input.projects,
          makeProject({
            id: ProjectId.make("unrelated-project"),
            environmentId: remoteEnvironmentId,
            workspaceRoot: "/tmp/unrelated-project",
          }),
        ],
        excludedEnvironmentIds: remoteOnly,
      }),
      hidden: [],
      toMigrate: restored,
    });
    expect(scope.shownProjectGroups?.map((group) => group.projectKey)).toEqual(keys);
    expect(scope.scopedProjectKeys).toEqual(new Set(["env-remote:project-1"]));
  });

  it("dedupes stale project rows before logical grouping", () => {
    const staleWithoutRepositoryIdentity = makeProject({
      id: ProjectId.make("project-stale"),
      repositoryIdentity: null,
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    const canonical = makeProject({
      id: ProjectId.make("project-canonical"),
      repositoryIdentity,
      updatedAt: "2026-01-02T00:00:00.000Z",
    });
    const remote = makeProject({
      id: ProjectId.make("project-remote"),
      environmentId: remoteEnvironmentId,
      repositoryIdentity,
    });

    const snapshots = buildSidebarProjectSnapshots({
      projects: [staleWithoutRepositoryIdentity, canonical, remote],
      settings: defaultGroupingSettings,
      primaryEnvironmentId,
      resolveEnvironmentLabel: (environmentId) =>
        environmentId === remoteEnvironmentId ? "remote" : "primary",
    });

    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]?.projectKey).toBe(repositoryIdentity.canonicalKey);
    expect(snapshots[0]?.memberProjects.map((project) => project.id)).toEqual([
      canonical.id,
      remote.id,
    ]);
    expect(snapshots[0]?.memberProjectRefs).toEqual([
      {
        environmentId: primaryEnvironmentId,
        projectId: staleWithoutRepositoryIdentity.id,
      },
      { environmentId: primaryEnvironmentId, projectId: canonical.id },
      { environmentId: remoteEnvironmentId, projectId: remote.id },
    ]);

    const [pickerEntry] = buildSidebarProjectPickerEntries({
      groups: snapshots,
      preferredProjectRef: {
        environmentId: primaryEnvironmentId,
        projectId: staleWithoutRepositoryIdentity.id,
      },
    });
    expect(pickerEntry?.isPreferred).toBe(true);
    expect(pickerEntry?.targetProject.id).toBe(canonical.id);
  });

  it("keeps the current environment when available and falls back otherwise", () => {
    const currentPrimary = makeProject({ repositoryIdentity });
    const currentRemote = makeProject({
      id: ProjectId.make("current-remote"),
      environmentId: remoteEnvironmentId,
      repositoryIdentity,
    });
    const destinationRepositoryIdentity = {
      canonicalKey: "github.com/example/destination",
      locator: {
        source: "git-remote" as const,
        remoteName: "origin",
        remoteUrl: "https://github.com/example/destination.git",
      },
    };
    const destinationPrimary = makeProject({
      id: ProjectId.make("destination-primary"),
      title: "destination",
      workspaceRoot: "/tmp/destination",
      repositoryIdentity: destinationRepositoryIdentity,
    });
    const destinationRemoteIdentity = {
      ...destinationRepositoryIdentity,
      rootPath: "/remote/destination",
    };
    const destinationRemoteSubfolder = makeProject({
      id: ProjectId.make("destination-remote-subfolder"),
      environmentId: remoteEnvironmentId,
      title: "destination-app",
      workspaceRoot: "/remote/destination/app",
      repositoryIdentity: destinationRemoteIdentity,
    });
    const destinationRemote = makeProject({
      id: ProjectId.make("destination-remote"),
      environmentId: remoteEnvironmentId,
      title: "destination",
      workspaceRoot: "/remote/destination",
      repositoryIdentity: destinationRemoteIdentity,
    });
    const fallbackPrimary = makeProject({
      id: ProjectId.make("fallback-primary"),
      title: "fallback",
      workspaceRoot: "/tmp/fallback",
    });
    const groups = buildSidebarProjectSnapshots({
      projects: [
        currentPrimary,
        currentRemote,
        destinationPrimary,
        destinationRemoteSubfolder,
        destinationRemote,
        fallbackPrimary,
      ],
      settings: defaultGroupingSettings,
      primaryEnvironmentId,
      resolveEnvironmentLabel: () => null,
    });

    const entries = buildSidebarProjectPickerEntries({
      groups,
      preferredProjectRef: {
        environmentId: remoteEnvironmentId,
        projectId: currentRemote.id,
      },
    });
    const destination = entries.find(
      (entry) => entry.group.projectKey === destinationRepositoryIdentity.canonicalKey,
    );
    const fallback = entries.find((entry) => entry.group.displayName === "fallback");

    expect(destination?.targetProject).toMatchObject({
      environmentId: remoteEnvironmentId,
      id: destinationRemote.id,
    });
    expect(fallback?.targetProject).toMatchObject({
      environmentId: primaryEnvironmentId,
      id: fallbackPrimary.id,
    });
  });

  it("targets a member on a host the sidebar filter shows", () => {
    const primary = makeProject({ repositoryIdentity });
    const remote = makeProject({
      id: ProjectId.make("remote"),
      environmentId: remoteEnvironmentId,
      repositoryIdentity,
    });
    const groups = buildSidebarProjectSnapshots({
      projects: [primary, remote],
      settings: defaultGroupingSettings,
      primaryEnvironmentId,
      resolveEnvironmentLabel: () => null,
    });

    const [entry] = buildSidebarProjectPickerEntries({
      groups,
      preferredProjectRef: { environmentId: primaryEnvironmentId, projectId: primary.id },
      hostScope: [remoteEnvironmentId],
    });
    expect(entry?.targetProject).toMatchObject({ environmentId: remoteEnvironmentId });
  });

  it("says when a project lives only on hidden hosts", () => {
    const remoteOnly = makeProject({
      id: ProjectId.make("remote-only"),
      environmentId: remoteEnvironmentId,
      title: "remote-only",
      workspaceRoot: "/remote/remote-only",
    });
    const groups = buildSidebarProjectSnapshots({
      projects: [remoteOnly],
      settings: defaultGroupingSettings,
      primaryEnvironmentId,
      resolveEnvironmentLabel: () => null,
    });

    const [entry] = buildSidebarProjectPickerEntries({
      groups,
      preferredProjectRef: null,
      hostScope: [primaryEnvironmentId],
    });
    expect(entry?.onHiddenHostsOnly).toBe(true);
    expect(entry?.targetProject.environmentId).toBe(remoteEnvironmentId);
  });

  it("says every project lives on hidden hosts when every host is hidden", () => {
    const groups = buildSidebarProjectSnapshots({
      projects: [makeProject()],
      settings: defaultGroupingSettings,
      primaryEnvironmentId,
      resolveEnvironmentLabel: () => null,
    });

    const [entry] = buildSidebarProjectPickerEntries({
      groups,
      preferredProjectRef: null,
      hostScope: [],
    });
    expect(entry?.onHiddenHostsOnly).toBe(true);
  });
});

describe("sidebar project filter", () => {
  const groupsOf = (names: ReadonlyArray<string>) =>
    buildSidebarProjectSnapshots({
      projects: names.map((name) =>
        makeProject({ id: ProjectId.make(name), title: name, workspaceRoot: `/work/${name}` }),
      ),
      settings: defaultGroupingSettings,
      primaryEnvironmentId,
      resolveEnvironmentLabel: () => null,
    });
  const keyOf = (groups: ReturnType<typeof groupsOf>, name: string) =>
    groups.find((group) => group.displayName === name)!.projectKey;
  const names = (groups: ReadonlyArray<{ displayName: string }> | null) =>
    groups === null ? null : groups.map((group) => group.displayName);

  it("shows every project and filters no thread while nothing is hidden", () => {
    const scope = resolveSidebarProjectScope({ groups: groupsOf(["a", "b"]), hidden: [] });
    expect(scope.shownProjectGroups).toBeNull();
    expect(scope.scopedProjectKeys).toBeNull();
  });

  it("shows every project but the hidden ones, and a project added later", () => {
    const groups = groupsOf(["a", "b", "c"]);
    const scope = resolveSidebarProjectScope({ groups, hidden: [keyOf(groups, "b")] });
    expect(names(scope.shownProjectGroups)).toEqual(["a", "c"]);
    expect(names(scope.hiddenProjectGroups)).toEqual(["b"]);
    expect([...scope.scopedProjectKeys!]).toEqual([
      `${primaryEnvironmentId}:a`,
      `${primaryEnvironmentId}:c`,
    ]);
  });

  it("shows no project when every project is hidden", () => {
    const groups = groupsOf(["a", "b"]);
    const scope = resolveSidebarProjectScope({ groups, hidden: groups.map((g) => g.projectKey) });
    expect(scope.shownProjectGroups).toEqual([]);
    expect([...scope.scopedProjectKeys!]).toEqual([]);
  });

  it("keeps a hidden project that is gone hidden, so it returns hidden", () => {
    const groups = groupsOf(["a"]);
    const scope = resolveSidebarProjectScope({ groups, hidden: ["gone"] });
    expect(scope.shownProjectGroups).toBeNull();
    expect(scope.hiddenKeys).toEqual(["gone"]);
  });

  it("turns a saved choice of projects into every other project hidden once projects load", () => {
    const groups = groupsOf(["a", "b", "c"]);
    const scope = resolveSidebarProjectScope({
      groups,
      hidden: [],
      toMigrate: [keyOf(groups, "b")],
      canClearMissingScope: true,
    });
    expect(names(scope.shownProjectGroups)).toEqual(["b"]);
    expect(scope.migrated).toEqual([keyOf(groups, "a"), keyOf(groups, "c")]);
  });

  it("shows the saved choice until every project has loaded, then migrates", () => {
    const groups = groupsOf(["a", "b"]);
    const before = resolveSidebarProjectScope({
      groups,
      hidden: [],
      toMigrate: [keyOf(groups, "b")],
    });
    expect(names(before.shownProjectGroups)).toEqual(["b"]);
    expect(before.migrated).toBeNull();
  });
});
