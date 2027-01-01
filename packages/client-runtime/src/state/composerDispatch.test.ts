import { decodeBackupMail } from "@t3tools/shared/backupMail";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "vite-plus/test";

import {
  backupComposerMessage,
  compactionBlocksSteering,
  composerRunsDraftLocally,
  resolveDeclaredBackupInboxes,
  threadNeedsBackup,
} from "./composerDispatch.ts";
import type { EnvironmentThreadShell } from "./models.ts";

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

function shellFixture(overrides: Record<string, unknown> = {}): EnvironmentThreadShell {
  return {
    id: ThreadId.make("thread-backup"),
    environmentId: EnvironmentId.make("env-b"),
    title: "Backup inbox",
    archivedAt: null,
    handoff: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    runtimeMode: "full-access",
    interactionMode: "default",
    modelSelection: { instanceId: "provider", model: "model" },
    runtime: {
      status: "idle",
      activeRunId: null,
      providerInstanceId: "provider",
      lastErrorClass: null,
      updatedAt: "2026-12-27T00:00:00.000Z",
    },
    ...overrides,
  } as unknown as EnvironmentThreadShell;
}

// state:agent.session=idle,running,quota-refused
it("treats a wedged or seat-blocked thread as needing backup, a busy one as not", () => {
  const now = Date.parse("2026-12-27T00:03:00.000Z");
  const wedged = shellFixture({
    runtime: {
      status: "starting",
      activeRunId: "run-1",
      providerInstanceId: "provider",
      lastErrorClass: null,
      updatedAt: "2026-12-27T00:00:00.000Z",
    },
    latestRun: { runId: "run-1", startedAt: "2026-12-27T00:00:00.000Z" },
  });
  expect(threadNeedsBackup(wedged, now)).toBe(true);
  expect(threadNeedsBackup(wedged, now - 60_000)).toBe(false);

  const seatBlocked = shellFixture({
    runtime: {
      status: "failed",
      activeRunId: null,
      providerInstanceId: "provider",
      lastErrorClass: "seat_unavailable",
      updatedAt: "2026-12-27T00:00:00.000Z",
    },
  });
  expect(threadNeedsBackup(seatBlocked, now)).toBe(true);
  expect(threadNeedsBackup(shellFixture(), now)).toBe(false);
  expect(threadNeedsBackup(null, now)).toBe(false);
});

it("picks only a reciprocal, unarchived, idle backup on another environment and falls back to connected configs", () => {
  const source = {
    environmentId: EnvironmentId.make("env-a"),
    threadId: ThreadId.make("thread-source"),
  };
  const backupRef = {
    environmentId: EnvironmentId.make("env-b"),
    threadId: ThreadId.make("thread-backup"),
  };
  const read =
    (reciprocal: boolean, overrides: Record<string, unknown> = {}) =>
    () => ({
      shell: shellFixture(overrides),
      label: "Host B",
      inboxes: reciprocal ? [backupRef] : [source],
    });

  const resolved = resolveDeclaredBackupInboxes(undefined, [[backupRef], [backupRef, source]]);
  expect(resolved).toEqual([backupRef, source]);

  const picked = backupComposerMessage({
    source,
    mode: "auto",
    text: "please fix this",
    inboxes: resolved,
    read: read(true),
    now: Date.parse("2026-12-27T00:03:00.000Z"),
  });
  expect(picked?.ref).toEqual(backupRef);
  expect(decodeBackupMail(picked?.text ?? "")).toEqual({
    ref: source,
    mode: "auto",
    prompt: "please fix this",
  });
  expect(picked?.text).toContain("Held mail for the linked thread");
  expect(picked?.text).toContain("Do not answer it.");
  expect(picked?.text).toContain("please fix this");

  expect(
    backupComposerMessage({
      source,
      mode: "auto",
      text: "please fix this",
      inboxes: [backupRef],
      read: read(true, { archivedAt: "2026-12-27T00:00:00.000Z" }),
    }),
  ).toBeNull();
  expect(
    backupComposerMessage({
      source,
      mode: "auto",
      text: "please fix this",
      inboxes: [backupRef],
      read: read(false),
    }),
  ).toBeNull();
  expect(
    backupComposerMessage({
      source,
      mode: "auto",
      text: "please fix this",
      inboxes: [{ ...backupRef, environmentId: source.environmentId }],
      read: read(true),
    }),
  ).toBeNull();
  expect(
    backupComposerMessage({
      source,
      mode: "auto",
      text: "/compact",
      inboxes: [backupRef],
      read: read(true),
    }),
  ).toBeNull();
});
