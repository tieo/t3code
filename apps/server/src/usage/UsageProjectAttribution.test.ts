import { describe, expect, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { UsageProviderKind } from "@t3tools/contracts/usage";

import { BUILT_IN_USAGE_DRIVERS } from "../provider/builtInDrivers.ts";
import { makeUsageOrigins } from "./UsageProjectAttribution.ts";

const project = (name: string, workspaceRoot = `/srv/code/${name}`) => ({
  projectId: ProjectId.make(name),
  title: name,
  workspaceRoot,
});
const session = (driver: string, nativeId: string, owner = project("harbor")) => ({
  ...owner,
  driver,
  nativeId,
  threadId: ThreadId.make(`thread-${nativeId}`),
  threadTitle: `Title ${nativeId}`,
});
const scratch = project("No project", "/var/lib/t3/scratch");

const drivers = new Map<UsageProviderKind, string>(
  BUILT_IN_USAGE_DRIVERS.flatMap((driver) =>
    driver.usage === undefined ? [] : [[driver.usage.provider, driver.driverKind] as const],
  ),
);

const origins = makeUsageOrigins({
  driverOf: (provider) => drivers.get(provider),
  scratchRoot: "/var/lib/t3/scratch",
  sessions: [
    ...[...drivers.values()].map((driver) => session(driver, `own-${driver}`)),
    session("muse", "parent"),
    session("pi", "/sessions/a.jsonl"),
    session("codex", "claimed-twice"),
    session("codex", "claimed-twice", project("ledger")),
    session("codex", "scratch-session", scratch),
  ],
  folders: [
    ...["harbor", "harbor-android", "ledger"].map((name) => ({
      ...project(name),
      folder: `/srv/code/${name}`,
    })),
    { ...project("harbor"), folder: "/var/lib/t3/worktrees/harbor/t3-1" },
    { ...scratch, folder: "/var/lib/t3/scratch" },
  ],
});
const titleOf = (
  provider: UsageProviderKind,
  sessionId: string,
  rest: { transcriptPath?: string; encodedFolder?: string } = {},
) => origins({ provider, sessionId, ...rest }).project?.title;

describe("makeUsageOrigins", () => {
  it.each([...drivers])("finds the thread's project for %s", (provider, driver) => {
    expect(origins({ provider, sessionId: `own-${driver}` })).toMatchObject({
      project: { title: "harbor" },
      title: `Title own-${driver}`,
    });
  });

  it("follows a subagent to its parent and Pi to its archived file", () => {
    expect(
      titleOf("muse", "child", { transcriptPath: "/m/2026/parent/subagent/child/session.jsonl" }),
    ).toBe("harbor");
    expect(titleOf("pi", "header-id", { transcriptPath: "/sessions/a.jsonl.zst" })).toBe("harbor");
  });

  it("places sessions T3 did not run by folder, the longest match first", () => {
    const folder = (encodedFolder: string) => titleOf("claude", encodedFolder, { encodedFolder });
    expect(folder("-srv-code-harbor")).toBe("harbor");
    expect(folder("-srv-code-harbor-android")).toBe("harbor-android");
    expect(folder("-var-lib-t3-worktrees-harbor-t3-1")).toBe("harbor");
    expect(folder("-srv-code-never-opened")).toBe("never-opened");
    expect(folder("-tmp")).toBeUndefined();
  });

  it("claims no project where there is none or two threads disagree", () => {
    expect(titleOf("codex", "claimed-twice")).toBeUndefined();
    expect(titleOf("codex", "scratch-session")).toBeUndefined();
    expect(origins({ provider: "codex", sessionId: "scratch-session" }).title).toBe(
      "Title scratch-session",
    );
    expect(titleOf("codex", "unknown")).toBeUndefined();
  });
});
