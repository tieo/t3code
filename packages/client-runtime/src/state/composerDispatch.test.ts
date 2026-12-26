import { expect, it } from "vite-plus/test";

import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  backupComposerMessage,
  compactionBlocksSteering,
  composerRunsDraftLocally,
  threadNeedsBackup,
} from "./composerDispatch.ts";

it("blocks steering for explicit compaction, and for automatic compaction unless the provider takes steers then", () => {
  const during = (
    text: string | undefined,
    attachments: ReadonlyArray<unknown> = [],
    steersDuringCompaction = true,
  ) =>
    compactionBlocksSteering({
      compactCommandIsActive: false,
      compactionRunning: true,
      steersDuringCompaction,
      run: { userMessageId: "user" },
      messages: [
        ...(text === undefined ? [] : [{ id: "user", text, attachments }]),
        { id: "later", text: "/compact" },
      ],
    });

  for (const text of ["/compact", "  /COMPACT  ", "/compact keep the debugging notes"]) {
    expect(during(text)).toBe(true);
  }
  for (const text of ["Read the code", "/compactify", "please /compact", undefined]) {
    expect(during(text)).toBe(false);
  }
  expect(during("/compact", [{}])).toBe(false);
  expect(during("Read the code", [], false)).toBe(true);

  expect(
    compactionBlocksSteering({
      compactCommandIsActive: true,
      compactionRunning: false,
      steersDuringCompaction: true,
      run: undefined,
      messages: undefined,
    }),
  ).toBe(true);
  expect(
    compactionBlocksSteering({
      compactCommandIsActive: false,
      compactionRunning: false,
      steersDuringCompaction: false,
      run: { userMessageId: "user" },
      messages: [{ id: "user", text: "/compact" }],
    }),
  ).toBe(false);
});

it("treats only the commands the composer runs itself as local", () => {
  const none = {
    holdsOnlyText: true,
    sideChat: false,
    usageLimits: false,
    codexFeedback: false,
    freshSession: false,
    fork: false,
  };
  const all = {
    ...none,
    sideChat: true,
    usageLimits: true,
    codexFeedback: true,
    freshSession: true,
    fork: true,
  };
  for (const text of ["/btw why?", "/usage-limits", "/feedback slow", "/clear", "/fork"]) {
    expect(composerRunsDraftLocally({ ...all, text })).toBe(true);
    expect(composerRunsDraftLocally({ ...none, text })).toBe(false);
  }
  expect(composerRunsDraftLocally({ ...all, text: "fix the bug" })).toBe(false);
  expect(composerRunsDraftLocally({ ...all, holdsOnlyText: false, text: "/clear" })).toBe(false);
  expect(composerRunsDraftLocally({ ...all, holdsOnlyText: false, text: "/side why?" })).toBe(true);
});

it("routes text once to a mutually declared inbox on another host", () => {
  const source = { environmentId: EnvironmentId.make("home"), threadId: ThreadId.make("original") };
  const ref = { environmentId: EnvironmentId.make("peer"), threadId: ThreadId.make("inbox") };
  const shell = {
    environmentId: ref.environmentId,
    id: ref.threadId,
    title: "Inbox",
    archivedAt: null,
    handoff: null,
  };
  const route = (text: string, declared: boolean, waiting: boolean) =>
    backupComposerMessage({
      source,
      text,
      inboxes: [source, ref],
      read: (candidate) => {
        expect(candidate).toEqual(ref);
        return {
          label: "Peer",
          shell: { ...shell, hasPendingUserInput: waiting } as never,
          inboxes: declared ? [ref] : [],
        };
      },
    });
  expect(route("Check it", true, false)).toMatchObject({
    ref,
    destination: "Peer / Inbox",
    text: expect.stringContaining("original"),
  });
  expect(route("Check it", true, false)?.text).toMatch(/Check it$/);
  expect(route("Check it", false, false)).toBeNull();
  expect(route("Check it", true, true)).toBeNull();
  expect(route("/clear", true, false)).toBeNull();
});

it("uses the failure of the current seat only", () => {
  const failed = (instanceId: string, lastErrorClass: string) =>
    threadNeedsBackup({
      modelSelection: { instanceId },
      runtime: { status: "failed", providerInstanceId: "first", lastErrorClass },
    } as never);
  expect(failed("first", "seat_unavailable")).toBe(true);
  expect(failed("second", "seat_unavailable")).toBe(false);
  expect(failed("first", "permission_error")).toBe(false);
});

it("skips a stalled start without mistaking a long running turn for an outage", () => {
  const start = "2026-01-01T10:00:00Z";
  const needsBackup = (status: string, elapsed: number, newer = false) =>
    threadNeedsBackup(
      {
        runtime: {
          status,
          activeRunId: "active",
          updatedAt: "2026-01-01T10:02:30Z",
        },
        latestRun: { runId: newer ? "queued" : "active", startedAt: start },
      } as never,
      Date.parse(start) + elapsed,
    );
  expect(needsBackup("starting", 149_999)).toBe(false);
  expect(needsBackup("starting", 150_000)).toBe(true);
  expect(needsBackup("starting", 150_000, true)).toBe(false);
  expect(needsBackup("running", 600_000)).toBe(false);
});
