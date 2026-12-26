import { describe, expect, it, vi } from "@effect/vitest";
import type { SharePayload } from "expo-sharing";

import type { IncomingShareDraft } from "./incoming-share-model";
import { IncomingShareInbox, type IncomingShareInboxDependencies } from "./incoming-share-inbox";

const PAYLOAD: SharePayload = {
  shareType: "text",
  mimeType: "text/plain",
  value: "Fix this",
};

function draft(id: string, createdAt = "2026-07-16T08:00:00.000Z"): IncomingShareDraft {
  return {
    schemaVersion: 1,
    id,
    createdAt,
    text: PAYLOAD.value,
    attachments: [],
    warnings: [],
  };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

function createHarness(overrides: Partial<IncomingShareInboxDependencies> = {}) {
  const persisted = new Map<string, IncomingShareDraft>();
  let payloads: ReadonlyArray<SharePayload> = [PAYLOAD];
  const dependencies: IncomingShareInboxDependencies = {
    loadDrafts: async () => [...persisted.values()],
    writeDraft: async (value) => {
      persisted.set(value.id, value);
    },
    removeDraft: async (shareId) => {
      persisted.delete(shareId);
    },
    getPayloads: () => payloads,
    clearPayloads: () => {
      payloads = [];
    },
    buildDraft: async ({ id, createdAt }) => ({
      draft: draft(id, createdAt),
      cleanup: async () => undefined,
    }),
    idForPayloads: async () => "share-stable",
    now: () => "2026-07-16T08:00:00.000Z",
    ...overrides,
  };
  return { inbox: new IncomingShareInbox(dependencies), persisted };
}

describe("IncomingShareInbox", () => {
  it("coalesces a replay of an already-persisted native handoff", async () => {
    const buildDraft = vi.fn(async ({ id, createdAt }) => ({
      draft: draft(id, createdAt),
      cleanup: async () => undefined,
    }));
    const cleanupReplayedPayloads = vi.fn(async () => undefined);
    const { inbox, persisted } = createHarness({ buildDraft, cleanupReplayedPayloads });
    persisted.set("share-stable", draft("share-stable"));

    await expect(inbox.refresh({ ingestNative: true })).resolves.toEqual([draft("share-stable")]);
    expect(buildDraft).not.toHaveBeenCalled();
    expect(cleanupReplayedPayloads).toHaveBeenCalledWith([PAYLOAD]);

    await expect(inbox.consume("share-stable")).resolves.toEqual([]);
    await expect(inbox.refresh({ ingestNative: true })).resolves.toEqual([]);
    expect(buildDraft).not.toHaveBeenCalled();
  });

  it("reports a new handoff of the same selection without duplicating its draft on resume", async () => {
    const onRedelivery = vi.fn();
    let payloads: ReadonlyArray<SharePayload> = [PAYLOAD];
    const { inbox, persisted } = createHarness({
      getPayloads: () => payloads,
      clearPayloads: () => {
        payloads = [];
      },
      onRedelivery,
    });
    const resume = () => inbox.refresh({ ingestNative: true });
    await resume();
    await resume();
    expect(onRedelivery).not.toHaveBeenCalled();

    payloads = [PAYLOAD];
    await Promise.all([resume(), resume()]);
    expect(onRedelivery).toHaveBeenCalledExactlyOnceWith("share-stable");
    expect(persisted.size).toBe(1);
  });

  it("puts the explicitly shared selection first even when a newer draft exists", async () => {
    const onRedelivery = vi.fn();
    const { inbox, persisted } = createHarness({ onRedelivery });
    const first = draft("share-stable");
    const second = draft("share-other", "2026-07-16T08:01:00.000Z");
    persisted.set(first.id, first);
    persisted.set(second.id, second);
    await expect(inbox.refresh({ ingestNative: false })).resolves.toEqual([second, first]);

    await expect(inbox.refresh({ ingestNative: true })).resolves.toEqual([first, second]);
    await expect(inbox.refresh({ ingestNative: true })).resolves.toEqual([first, second]);
    expect(onRedelivery).toHaveBeenCalledExactlyOnceWith(first.id);
    expect(persisted.size).toBe(2);
  });

  it("accepts an immediate repeat after Android cleared the intent but cache cleanup failed", async () => {
    let payloads: ReadonlyArray<SharePayload> = [PAYLOAD];
    const cleanupError = new Error("cache cleanup failed");
    const onClearError = vi.fn();
    const { inbox, persisted } = createHarness({
      getPayloads: () => payloads,
      clearPayloads: () => {
        payloads = [];
        throw cleanupError;
      },
      onClearError,
    });
    await inbox.refresh({ ingestNative: true });
    expect(onClearError).toHaveBeenCalledWith(cleanupError);
    await inbox.consume("share-stable");
    payloads = [PAYLOAD];
    await expect(inbox.refresh({ ingestNative: true })).resolves.toEqual([draft("share-stable")]);
    expect(persisted.size).toBe(1);
  });

  it("preserves the saved draft and retries only the clear if readback also fails", async () => {
    const readError = new Error("native read failed");
    const getPayloads = vi.fn(() => [PAYLOAD]);
    getPayloads.mockReturnValueOnce([PAYLOAD]).mockImplementationOnce(() => {
      throw readError;
    });
    const clearPayloads = vi.fn().mockImplementationOnce(() => {
      throw new Error("clear failed");
    });
    const onClearError = vi.fn();
    const { inbox } = createHarness({ getPayloads, clearPayloads, onClearError });
    await expect(inbox.refresh({ ingestNative: true })).resolves.toEqual([draft("share-stable")]);
    expect(onClearError).toHaveBeenCalledWith(readError);
    await inbox.consume("share-stable");
    await expect(inbox.refresh({ ingestNative: true })).resolves.toEqual([]);
    expect(clearPayloads).toHaveBeenCalledTimes(2);
  });

  it("retries a failed acknowledgement without recreating a consumed share", async () => {
    const clearPayloads = vi.fn().mockImplementationOnce(() => {
      throw new Error("clear failed");
    });
    const { inbox, persisted } = createHarness({ clearPayloads });
    await inbox.refresh({ ingestNative: true });
    await inbox.consume("share-stable");

    await expect(inbox.refresh({ ingestNative: true })).resolves.toEqual([]);
    expect(clearPayloads).toHaveBeenCalledTimes(2);
    expect(persisted.size).toBe(0);
  });

  it("keeps the native handoff available when persistence fails and acknowledges it after retry", async () => {
    let failWrite = true;
    const { inbox, persisted } = createHarness({
      writeDraft: async (value) => {
        if (failWrite) throw new Error("disk busy");
        persisted.set(value.id, value);
      },
    });

    await expect(inbox.refresh({ ingestNative: true })).rejects.toThrow("disk busy");
    expect(persisted.size).toBe(0);

    failWrite = false;
    await expect(inbox.refresh({ ingestNative: true })).resolves.toEqual([draft("share-stable")]);
    expect([...persisted.values()]).toEqual([draft("share-stable")]);

    await expect(inbox.consume("share-stable")).resolves.toEqual([]);
    await expect(inbox.refresh({ ingestNative: true })).resolves.toEqual([]);
  });

  it("keeps the persisted share when native payload acknowledgement throws", async () => {
    const clearError = new Error("clear failed");
    const onClearError = vi.fn();
    const onRedelivery = vi.fn();
    let payloads: ReadonlyArray<SharePayload> = [PAYLOAD];
    const { inbox, persisted } = createHarness({
      getPayloads: () => payloads,
      clearPayloads: () => {
        throw clearError;
      },
      onClearError,
      onRedelivery,
    });

    await expect(inbox.refresh({ ingestNative: true })).resolves.toEqual([draft("share-stable")]);
    expect([...persisted.values()]).toEqual([draft("share-stable")]);
    expect(onClearError).toHaveBeenCalledWith(clearError);
    await inbox.refresh({ ingestNative: false });
    await inbox.refresh({ ingestNative: true });
    expect(onRedelivery).not.toHaveBeenCalled();

    payloads = [];
    await inbox.refresh({ ingestNative: true });
    payloads = [PAYLOAD];
    await inbox.refresh({ ingestNative: true });
    expect(onRedelivery).toHaveBeenCalledExactlyOnceWith("share-stable");
    expect(persisted.size).toBe(1);
  });

  it("reads the stored drafts again only for a native handoff or after a failure", async () => {
    let failLoad = false;
    const loadDrafts = vi.fn(async () => {
      if (failLoad) throw new Error("disk busy");
      return [draft("share-stable")];
    });
    const { inbox } = createHarness({ loadDrafts, getPayloads: () => [] });

    await inbox.refresh({ ingestNative: true });
    await expect(inbox.refresh({ ingestNative: true })).resolves.toEqual([draft("share-stable")]);
    expect(loadDrafts).toHaveBeenCalledTimes(1);

    failLoad = true;
    await expect(inbox.consume("share-stable")).rejects.toThrow("disk busy");
    failLoad = false;
    await inbox.refresh({ ingestNative: true });
    expect(loadDrafts).toHaveBeenCalledTimes(3);
  });

  it("serializes concurrent refreshes so one native payload creates one inbox item", async () => {
    const building = deferred();
    const buildDraft = vi.fn(async ({ id, createdAt }) => {
      await building.promise;
      return { draft: draft(id, createdAt), cleanup: async () => undefined };
    });
    const { inbox } = createHarness({ buildDraft });

    const first = inbox.refresh({ ingestNative: true });
    const second = inbox.refresh({ ingestNative: true });
    building.resolve();

    await expect(Promise.all([first, second])).resolves.toEqual([
      [draft("share-stable")],
      [draft("share-stable")],
    ]);
    expect(buildDraft).toHaveBeenCalledTimes(1);
  });

  it("consumes only the addressed share when another share has identical content", async () => {
    const { inbox, persisted } = createHarness();
    persisted.set("share-first", draft("share-first", "2026-07-16T07:59:00.000Z"));
    persisted.set("share-second", draft("share-second"));

    await expect(inbox.refresh({ ingestNative: false })).resolves.toEqual([
      draft("share-second"),
      draft("share-first", "2026-07-16T07:59:00.000Z"),
    ]);
    await expect(inbox.consume("share-second")).resolves.toEqual([
      draft("share-first", "2026-07-16T07:59:00.000Z"),
    ]);
    expect([...persisted.values()]).toEqual([draft("share-first", "2026-07-16T07:59:00.000Z")]);
  });

  it("durably reserves a share for one project before draft import", async () => {
    const { inbox, persisted } = createHarness();
    persisted.set("share-stable", draft("share-stable"));
    const destination = { environmentId: "environment-1", projectId: "project-1" };

    await expect(inbox.reserve("share-stable", destination)).resolves.toEqual([
      { ...draft("share-stable"), destination },
    ]);
    expect(persisted.get("share-stable")?.destination).toEqual(destination);
    await expect(inbox.reserve("share-stable", destination)).resolves.toEqual([
      { ...draft("share-stable"), destination },
    ]);
  });
});

it("reserves shared content for one thread even inside the same project", async () => {
  const { inbox, persisted } = createHarness();
  persisted.set("share-stable", draft("share-stable"));
  const first = { environmentId: "environment", projectId: "project", threadId: "first" };
  const second = { ...first, threadId: "second" };
  await inbox.reserve("share-stable", first);
  await expect(inbox.reserve("share-stable", second)).rejects.toThrow();
  await expect(inbox.releaseReservation("share-stable", second)).rejects.toThrow();
  expect(persisted.get("share-stable")?.destination).toEqual(first);
});
