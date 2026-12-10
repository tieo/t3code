import type { ScopedThreadRef } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  zenNewThreadTargets,
  zenTargetMatches,
  zenTargetOfSession,
  type ZenTarget,
} from "./zenTargets";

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

describe("new thread rows", () => {
  const project = (id: string, title: string, model: unknown) =>
    ({ environmentId: "e", id, title, defaultModelSelection: model }) as never;
  const model = { instanceId: "i", model: "m" } as never;

  it("offers the card's project first and no other project until he types", () => {
    const rows = zenNewThreadTargets(
      [project("p1", "PowerPrompt", model), project("p2", "Hexkeys", model)],
      model,
      (title) => `New thread in ${title}`,
    );
    const shown = zenTargetMatches([...all, ...rows], "", "p1");
    expect(shown.filter((entry) => entry.newIn !== null).map((entry) => entry.title)).toEqual([
      "New thread in PowerPrompt",
    ]);
  });

  it("lists other projects as he types, the card's own first", () => {
    const rows = zenNewThreadTargets(
      [project("p1", "Hex tools", model), project("p2", "Hexkeys", model)],
      model,
      (title) => `New thread in ${title}`,
    );
    const shown = zenTargetMatches(rows, "hex", "p2");
    expect(shown.map((entry) => entry.title)).toEqual([
      "New thread in Hexkeys",
      "New thread in Hex tools",
    ]);
  });

  it("starts a project with no default model on the given fallback, or offers none", () => {
    const bare = [project("p1", "PowerPrompt", null)];
    const label = (title: string) => `New thread in ${title}`;
    expect(zenNewThreadTargets(bare, model, label)[0]?.newIn?.modelSelection).toBe(model);
    expect(zenNewThreadTargets(bare, null, label)).toEqual([]);
  });
});

describe("the @ picker's order", () => {
  const model = { instanceId: "i", model: "m" } as never;
  const project = (id: string, title: string) =>
    ({ environmentId: "e", id, title, defaultModelSelection: model }) as never;
  const empty = (title: string): ZenTarget => ({ ...target(title, "Hexkeys"), empty: true });

  it("puts a new thread in the card's project first, before every session, and an empty thread after the real ones", () => {
    const fresh = zenNewThreadTargets(
      [project("p1", "PowerPrompt")],
      model,
      (title) => `New thread in ${title}`,
    );
    const shown = zenTargetMatches(
      [empty("New thread"), target("Hexkeys slide log", "Hexkeys"), ...fresh],
      "",
      "p1",
    );
    expect(shown.map((entry) => entry.title)).toEqual([
      "New thread in PowerPrompt",
      "Hexkeys slide log",
      "New thread",
    ]);
  });

  it("marks a thread with no run and no message as empty", () => {
    const base = { environmentId: "e", id: "t", title: "New thread" };
    expect(
      zenTargetOfSession({ ...base, latestRun: null, latestUserMessageAt: null } as never, "P")
        .empty,
    ).toBe(true);
    expect(
      zenTargetOfSession(
        { ...base, latestRun: { status: "completed" }, latestUserMessageAt: null } as never,
        "P",
      ).empty,
    ).toBeUndefined();
  });
});
