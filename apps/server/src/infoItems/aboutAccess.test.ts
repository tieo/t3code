import { describe, expect, it } from "@effect/vitest";

import { mayAnswerAbout } from "./aboutAccess.ts";

describe("mayAnswerAbout", () => {
  const item = { askerThreadId: "t-asker", ownerThreadId: "t-owner" };
  const projects = new Map([
    ["t-asker", "p-a"],
    ["t-owner", "p-a"],
    ["t-same", "p-a"],
    ["t-other", "p-b"],
  ]);
  const projectOf = (threadId: string) => projects.get(threadId) ?? null;

  it.each([
    ["the thread that asked", "t-asker", true],
    ["the thread it waits on", "t-owner", true],
    ["another thread of the same project", "t-same", true],
    ["a thread of another project", "t-other", false],
    ["a thread nobody knows", "t-ghost", false],
  ])("%s", (_name, caller, allowed) => {
    expect(mayAnswerAbout({ callerThreadId: caller, item, projectOf })).toBe(allowed);
  });
});
