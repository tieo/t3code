import type { ScopedThreadRef } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { zenTargetMatches, zenTargetOfSession, type ZenTarget } from "./zenTargets";

const target = (title: string, project: string | null): ZenTarget => ({
  ref: { environmentId: "e", threadId: title } as unknown as ScopedThreadRef,
  newIn: null,
  title,
  project,
  state: null,
});
const fresh = (project: string): ZenTarget => ({
  ref: null,
  newIn: { environmentId: "e", projectId: project, modelSelection: {} } as never,
  title: `New thread in ${project}`,
  project,
  state: null,
});
const all = [
  target("Hexkeys slide log", "Hexkeys"),
  target("Cost model", "PowerPrompt"),
  target("Slide log fix", "Other"),
];

describe("zenTargetMatches", () => {
  it("lists every session for an empty query", () => {
    expect(zenTargetMatches(all, "")).toHaveLength(3);
  });

  it("needs every word in the project or the title, titles starting with the query first", () => {
    expect(zenTargetMatches(all, "slide log").map((entry) => entry.title)).toEqual([
      "Slide log fix",
      "Hexkeys slide log",
    ]);
    expect(zenTargetMatches(all, "power cost")).toHaveLength(1);
    expect(zenTargetMatches(all, "nothing")).toHaveLength(0);
  });

  it("lists the new thread rows after the sessions, for the projects that match", () => {
    const rows = zenTargetMatches([fresh("Hexkeys"), ...all, fresh("PowerPrompt")], "hexkeys");
    expect(rows.map((entry) => entry.title)).toEqual([
      "Hexkeys slide log",
      "New thread in Hexkeys",
    ]);
  });
});

describe("zenTargetOfSession", () => {
  it("names a session as the card writes to it: its title, project and state", () => {
    expect(
      zenTargetOfSession(
        {
          environmentId: "e",
          id: "t1",
          title: "Cost model",
          latestRun: { status: "running" },
        } as never,
        "PowerPrompt",
      ),
    ).toEqual({
      ref: { environmentId: "e", threadId: "t1" },
      newIn: null,
      title: "Cost model",
      project: "PowerPrompt",
      state: "running",
    });
  });
});
