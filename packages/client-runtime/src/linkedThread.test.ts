import {
  EnvironmentId,
  EventId,
  MessageId,
  RunId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2ThreadHistoryPage,
  OrchestrationV2ThreadStreamItem,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type {
  PeerLinkClientPairingResult,
  PeerLinkForwardPairingResult,
} from "@t3tools/contracts/peerLink";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import { type ErrorReport, scrubReportText } from "@t3tools/shared/errorReporting";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { installClientErrorReporting } from "./errorReporting.ts";
import {
  linkedHandoffModel,
  linkedHandoffProposal,
  connectLinkedEnvironment,
  connectLinkedThread,
  followLinkedThread,
  LINKED_THREAD_RETRY_MS,
  LINKED_VIA_WAIT_MS,
  type LinkedEnvironmentConnection,
  type LinkedThreadView,
  reportLinkedConnectOutcome,
  waitForPresent,
} from "./linkedThread.ts";
import { v2Now, v2Projection, v2MessageRow } from "./state/orchestrationV2TestFixtures.ts";

const snapshot = (
  snapshotSequence: number,
  historyCursor: string | null = null,
): OrchestrationV2ThreadStreamItem => ({
  kind: "snapshot",
  snapshotSequence,
  projection: v2Projection,
  historyCursor,
  hasMoreHistory: historyCursor !== null,
});

const retitled = (sequence: number, title: string): OrchestrationV2ThreadStreamItem => ({
  kind: "event",
  sequence,
  event: {
    id: EventId.make(`event:${sequence}`),
    type: "thread.metadata-updated",
    threadId: v2Projection.thread.id,
    occurredAt: v2Now,
    payload: { ...v2Projection.thread, title },
  },
});

const failure = (reason: string) => ({ _tag: "PeerLinkThreadReadError", reason });
const titleOf = (view: LinkedThreadView) => view.thread.projection?.thread.title ?? null;

it.effect("keeps what it read while a linked environment is out of reach, and asks it again", () =>
  Effect.gen(function* () {
    const attempts = [
      Stream.make(snapshot(1), retitled(2, "Renamed")).pipe(
        Stream.concat(Stream.fail(failure("unreachable"))),
      ),
      Stream.make(snapshot(5)).pipe(Stream.concat(Stream.fail(failure("expired")))),
    ];
    let opened = 0;
    const views = yield* Queue.unbounded<LinkedThreadView>();
    const following = yield* followLinkedThread({
      items: () => Stream.suspend(() => attempts[opened++]!),
      historyPage: () => Effect.die("unused"),
    }).pipe(
      Stream.runForEach((view) => Queue.offer(views, view)),
      Effect.flip,
      Effect.forkChild,
    );

    expect(titleOf(yield* Queue.take(views))).toBe(v2Projection.thread.title);
    expect(titleOf(yield* Queue.take(views))).toBe("Renamed");
    // Out of reach: the thread stays as read, with the reason beside it.
    const waiting = yield* Queue.take(views);
    expect([titleOf(waiting), waiting.error]).toEqual(["Renamed", failure("unreachable")]);
    expect(opened).toBe(1);

    yield* TestClock.adjust(LINKED_THREAD_RETRY_MS);
    // It answers again: its snapshot replaces the thread and clears the reason.
    const back = yield* Queue.take(views);
    expect([titleOf(back), back.error, back.thread.sequence]).toEqual([
      v2Projection.thread.title,
      null,
      5,
    ]);
    // A link that expired cannot come back by waiting, so the stream ends with it.
    expect(yield* Fiber.join(following)).toEqual(failure("expired"));
    expect(opened).toBe(2);
  }),
);

it.effect("loads the turns before a snapshot's window once per request", () =>
  Effect.gen(function* () {
    const asked: string[] = [];
    const page: OrchestrationV2ThreadHistoryPage = {
      snapshotSequence: 1,
      items: [],
      nextCursor: null,
      hasMoreHistory: false,
    };
    const views = yield* Queue.unbounded<LinkedThreadView>();
    yield* followLinkedThread({
      items: () => Stream.make(snapshot(1, "cursor-1")).pipe(Stream.concat(Stream.never)),
      historyPage: (cursor) =>
        Effect.sync(() => {
          asked.push(cursor);
          return page;
        }),
    }).pipe(
      Stream.runForEach((view) => Queue.offer(views, view)),
      Effect.forkScoped,
    );

    const shown = yield* Queue.take(views);
    expect(shown.thread.historyCursor).toBe("cursor-1");
    shown.loadEarlier();
    // A second tap while the page loads asks for nothing more.
    shown.loadEarlier();
    expect((yield* Queue.take(views)).history).toEqual({ loading: true, failed: false });
    const loaded = yield* Queue.take(views);
    expect([loaded.history.loading, loaded.thread.historyCursor]).toEqual([false, null]);
    // Nothing is left to load.
    loaded.loadEarlier();
    expect(asked).toEqual(["cursor-1"]);
  }).pipe(Effect.scoped),
);

it.effect("preserves older loaded messages across a same-sequence linked snapshot refresh", () =>
  Effect.gen(function* () {
    const olderMessage: OrchestrationV2ConversationMessage = {
      id: MessageId.make("msg-older"),
      threadId: v2Projection.thread.id,
      runId: RunId.make("run-older"),
      nodeId: null,
      role: "assistant",
      text: "Earlier reply",
      streaming: false,
      attachments: [],
      createdBy: "agent",
      creationSource: "provider",
      createdAt: v2Now,
      updatedAt: v2Now,
    };
    const page: OrchestrationV2ThreadHistoryPage = {
      snapshotSequence: 1,
      items: [],
      messages: [olderMessage],
      nextCursor: null,
      hasMoreHistory: false,
    };
    const items = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
    const views = yield* Queue.unbounded<LinkedThreadView>();
    yield* followLinkedThread({
      items: () => Stream.fromQueue(items),
      historyPage: () => Effect.succeed(page),
    }).pipe(
      Stream.runForEach((view) => Queue.offer(views, view)),
      Effect.forkScoped,
    );

    yield* Queue.offer(items, snapshot(1, "cursor-1"));
    const first = yield* Queue.take(views);
    first.loadEarlier();
    yield* Queue.take(views); // loading: true
    const loaded = yield* Queue.take(views);
    expect(loaded.thread.projection?.messages.some((m) => m.id === olderMessage.id)).toBe(true);

    // Same-sequence snapshot refresh merges previously loaded history including messages.
    yield* Queue.offer(items, snapshot(1, "cursor-1"));
    const refreshed = yield* Queue.take(views);
    expect(refreshed.thread.projection?.messages.some((m) => m.id === olderMessage.id)).toBe(true);
  }).pipe(Effect.scoped),
);

it.effect(
  "resubscribes on unappliable text deltas and drops acceptTextDeltas after repeated mismatches",
  () =>
    Effect.gen(function* () {
      const messageId = MessageId.make("msg-stream");
      const itemId = TurnItemId.make("item-stream");
      const runId = RunId.make("run-stream");
      const later = DateTime.makeUnsafe("2026-06-20T00:00:01.000Z");
      const snap = (
        snapshotSequence: number,
        text: string,
        streaming = true,
      ): OrchestrationV2ThreadStreamItem => {
        const message: OrchestrationV2ConversationMessage = {
          id: messageId,
          threadId: v2Projection.thread.id,
          runId,
          nodeId: null,
          role: "assistant",
          text,
          streaming,
          attachments: [],
          createdBy: "agent",
          creationSource: "provider",
          createdAt: v2Now,
          updatedAt: v2Now,
        };
        const item: OrchestrationV2TurnItem = {
          id: itemId,
          type: "assistant_message",
          threadId: v2Projection.thread.id,
          runId,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: streaming ? "running" : "completed",
          title: null,
          startedAt: v2Now,
          completedAt: streaming ? null : later,
          updatedAt: v2Now,
          messageId,
          text,
          streaming,
        };
        return {
          kind: "snapshot",
          snapshotSequence,
          projection: {
            ...v2Projection,
            messages: [message],
            turnItems: [item],
            visibleTurnItems: [
              {
                position: 0,
                visibility: "local",
                sourceThreadId: v2Projection.thread.id,
                sourceItemId: itemId,
                item,
              },
            ],
          },
        };
      };
      const delta = (
        sequence: number,
        offset: number,
        chunk: string,
      ): OrchestrationV2ThreadStreamItem => ({
        kind: "text-delta",
        sequence,
        target: "message",
        id: messageId,
        mirrorItemId: itemId,
        offset,
        chunk,
        occurredAt: later,
      });

      const subs = yield* Queue.unbounded<{
        readonly acceptTextDeltas: boolean;
        readonly items: Queue.Queue<OrchestrationV2ThreadStreamItem>;
        readonly closed: Deferred.Deferred<void>;
      }>();
      const views = yield* Queue.unbounded<LinkedThreadView>();
      yield* followLinkedThread({
        items: ({ acceptTextDeltas }) =>
          Stream.unwrap(
            Effect.gen(function* () {
              const items = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
              const closed = yield* Deferred.make<void>();
              yield* Queue.offer(subs, { acceptTextDeltas, items, closed });
              return Stream.fromQueue(items).pipe(
                Stream.ensuring(Deferred.succeed(closed, undefined)),
              );
            }),
          ),
        historyPage: () => Effect.die("unused"),
      }).pipe(
        Stream.runForEach((view) => Queue.offer(views, view)),
        Effect.forkScoped,
      );

      const first = yield* Queue.take(subs);
      expect(first.acceptTextDeltas).toBe(true);
      yield* Queue.offerAll(first.items, [snap(10, "Hel"), delta(11, 3, "lo")]);
      expect((yield* Queue.take(views)).thread.projection?.messages[0]?.text).toBe("Hel");
      expect((yield* Queue.take(views)).thread.projection?.messages[0]?.text).toBe("Hello");

      // Mismatch #1: closes stale stream, drops trailing items, resubscribes with deltas.
      yield* Queue.offerAll(first.items, [delta(12, 99, "CORRUPT"), retitled(13, "Stale")]);
      const second = yield* Queue.take(subs);
      yield* Deferred.await(first.closed);
      expect(second.acceptTextDeltas).toBe(true);
      yield* Queue.offer(second.items, snap(15, "Hello recovered!"));
      const recovered = yield* Queue.take(views);
      expect(recovered.thread.projection?.messages[0]?.text).toBe("Hello recovered!");
      expect(titleOf(recovered)).toBe(v2Projection.thread.title);

      // Mismatch #2: stops asking for text deltas after 2 resyncs; #3 backs off 250 ms.
      yield* Queue.offer(second.items, delta(16, 99, "CORRUPT"));
      const third = yield* Queue.take(subs);
      yield* Deferred.await(second.closed);
      expect(third.acceptTextDeltas).toBe(false);
      yield* Queue.offerAll(third.items, [snap(17, "Still streaming"), delta(18, 99, "CORRUPT")]);
      yield* Queue.take(views);
      yield* Deferred.await(third.closed);
      yield* TestClock.adjust("249 millis");
      expect(Option.isNone(yield* Queue.poll(subs))).toBe(true);
      yield* TestClock.adjust("1 millis");
      const fourth = yield* Queue.take(subs);
      expect(fourth.acceptTextDeltas).toBe(false);
      yield* Queue.offer(fourth.items, snap(20, "Hello fallback!", false));
      expect((yield* Queue.take(views)).thread.projection?.messages[0]?.text).toBe(
        "Hello fallback!",
      );
    }).pipe(Effect.scoped),
);

describe("connectLinkedEnvironment", () => {
  const lan = "http://192.168.1.20:3773";
  const tailnet = "https://vm.tail.ts.net";
  const target = {
    environmentId: EnvironmentId.make("environment-vm"),
    label: "VM",
    urls: [lan, tailnet],
  };
  const credential: PeerLinkClientPairingResult = {
    type: "credential",
    ...target,
    credential: "ONE-TIME",
    expiresAt: DateTime.makeUnsafe(0),
  };
  const unsupported: PeerLinkClientPairingResult = {
    type: "unsupported",
    reason: "link_access",
    ...target,
  };
  const connect = (
    pairing: PeerLinkClientPairingResult | null,
    reachable: ReadonlyArray<string> | ((host: string) => Promise<boolean>),
    paired = true,
  ) => {
    const pairs: Array<{ host: string; pairingCode: string }> = [];
    return connectLinkedEnvironment({
      label: "vm (saved name)",
      requestPairing: async () => pairing,
      reaches:
        typeof reachable === "function" ? reachable : async (host) => reachable.includes(host),
      pair: async (input) => {
        pairs.push(input);
        return paired;
      },
    }).then((outcome) => ({ outcome, pairs }));
  };

  it("redeems the pairing at the first address this device reaches", async () => {
    expect(await connect(credential, [tailnet])).toEqual({
      outcome: { type: "connected" },
      pairs: [{ host: tailnet, pairingCode: "ONE-TIME" }],
    });
    expect((await connect(credential, [tailnet, lan])).pairs[0]?.host).toBe(lan);
  });

  it("says the machine is out of reach, and why, when no address answers", async () => {
    expect(await connect(credential, [])).toEqual({
      outcome: {
        type: "unreachable",
        label: "VM",
        reason: "forward_not_requested",
        probes: 2,
      },
      pairs: [],
    });
  });

  it("leaves pairing to the user when the link cannot do it, with an address filled in", async () => {
    const manual = (host: string | null) => ({
      outcome: { type: "manual", label: "VM", host },
      pairs: [],
    });
    expect(await connect(unsupported, [tailnet])).toEqual(manual(tailnet));
    // An address the user can correct beats an empty field.
    expect(await connect(unsupported, [])).toEqual(manual(lan));
    expect(await connect({ ...unsupported, urls: [] }, [])).toEqual(manual(null));
    // The linking environment never answered, so only the client's own name is known.
    expect((await connect(null, [lan])).outcome).toEqual({
      type: "manual",
      label: "vm (saved name)",
      host: null,
      reason: "pairing_null",
    });
    // The one-time pairing was refused where it was redeemed.
    expect((await connect(credential, [lan], false)).outcome).toEqual({
      type: "manual",
      label: "VM",
      host: lan,
    });
  });

  it("pairs at the linking environment's forward when no address of the linked one answers", async () => {
    const forward: PeerLinkForwardPairingResult = {
      type: "credential",
      environmentId: target.environmentId,
      label: "VM",
      path: "/peers/environment-vm/",
      credential: "FORWARD",
      expiresAt: DateTime.makeUnsafe(0),
      scopes: ["orchestration:read", "orchestration:operate"],
    };
    const through = async (
      viaHttpBaseUrl: string,
      answer: PeerLinkForwardPairingResult,
      reachable: ReadonlyArray<string> = [],
    ) => {
      const pairs: Array<{ host: string; pairingCode: string }> = [];
      const outcome = await connectLinkedEnvironment({
        label: "vm (saved name)",
        requestPairing: async () => credential,
        requestForwardPairing: async () => answer,
        viaHttpBaseUrl,
        reaches: async (host) => reachable.includes(host),
        pair: async (input) => {
          pairs.push(input);
          return true;
        },
      });
      return { outcome, pairs };
    };
    expect(await through("https://t3.example.com/", forward)).toEqual({
      outcome: { type: "connected" },
      pairs: [{ host: "https://t3.example.com/peers/environment-vm/", pairingCode: "FORWARD" }],
    });
    // An address of its own still wins: the forward is asked only when none answers.
    expect((await through("https://t3.example.com/", forward, [lan])).pairs).toEqual([
      { host: lan, pairingCode: "ONE-TIME" },
    ]);
    // The linking environment offers no forward, or this client reaches it through one itself.
    const unreachable = (reason: string) => ({
      outcome: { type: "unreachable", label: "VM", reason, probes: 2 },
      pairs: [],
    });
    expect(
      await through("https://t3.example.com/", {
        ...forward,
        type: "unsupported",
        reason: "refused",
      }),
    ).toEqual(unreachable("forward_unsupported:refused"));
    expect(await through("https://t3.example.com/peers/other/", forward)).toEqual(
      unreachable("via_is_forward"),
    );
  });

  it("asks for a code from the linked machine when the forward has none, and passes it on", async () => {
    const { urls: _urls, ...named } = target;
    const asked: Array<string | undefined> = [];
    const pairs: Array<{ host: string; pairingCode: string }> = [];
    const connect = (forwardPairingCode?: string) =>
      connectLinkedEnvironment({
        label: "vm (saved name)",
        requestPairing: async () => credential,
        requestForwardPairing: async (code): Promise<PeerLinkForwardPairingResult> => {
          asked.push(code);
          if (code === undefined) return { ...named, type: "unsupported", reason: "needs_code" };
          return code === "GOOD"
            ? {
                ...named,
                type: "credential",
                path: "/peers/environment-vm/",
                credential: "FORWARD",
                expiresAt: DateTime.makeUnsafe(0),
                scopes: ["orchestration:read"],
              }
            : { ...named, type: "unsupported", reason: "code_refused" };
        },
        ...(forwardPairingCode === undefined ? {} : { forwardPairingCode }),
        viaHttpBaseUrl: "https://t3.example.com/",
        reaches: async () => false,
        pair: async (input) => {
          pairs.push(input);
          return true;
        },
      });
    expect(await connect()).toEqual({ type: "forward_code", label: "VM", refused: false });
    expect(await connect("WRONG")).toEqual({ type: "forward_code", label: "VM", refused: true });
    expect(await connect("GOOD")).toEqual({ type: "connected" });
    expect(asked).toEqual([undefined, "WRONG", "GOOD"]);
    expect(pairs).toEqual([
      { host: "https://t3.example.com/peers/environment-vm/", pairingCode: "FORWARD" },
    ]);
  });
});

describe("why a press ends unreachable", () => {
  const named = { environmentId: EnvironmentId.make("environment-vm"), label: "VM" };
  const credential: PeerLinkClientPairingResult = {
    type: "credential",
    ...named,
    urls: ["http://lan.example:3773", "https://vm.example"],
    credential: "ONE-TIME",
    expiresAt: DateTime.makeUnsafe(0),
  };
  const press = (
    options: Partial<Parameters<typeof connectLinkedEnvironment>[0]> = {},
  ): ReturnType<typeof connectLinkedEnvironment> =>
    connectLinkedEnvironment({
      label: "VM",
      requestPairing: async () => credential,
      reaches: async () => false,
      pair: async () => true,
      ...options,
    });
  const reasonOf = async (options: Parameters<typeof press>[0]) => {
    const outcome = await press(options);
    return outcome.type === "unreachable" ? [outcome.reason, outcome.probes] : outcome;
  };

  it("names the step that skipped the forward", async () => {
    const forward = async () => null;
    expect(await reasonOf({ requestForwardPairing: forward })).toEqual(["no_via_url", 2]);
    expect(await reasonOf({ requestForwardPairing: forward, viaHttpBaseUrl: "" })).toEqual([
      "no_via_url",
      2,
    ]);
    expect(await reasonOf({ viaHttpBaseUrl: "https://t3.example.com/" })).toEqual([
      "forward_not_requested",
      2,
    ]);
    expect(
      await reasonOf({ requestForwardPairing: forward, viaHttpBaseUrl: "https://t3.example.com/" }),
    ).toEqual(["forward_null", 2]);
    expect(
      await reasonOf({
        requestForwardPairing: async () => Promise.reject(new Error("socket closed")),
        viaHttpBaseUrl: "https://t3.example.com/",
      }),
    ).toEqual(["forward_null", 2]);
    expect(
      await reasonOf({
        requestForwardPairing: async () => ({
          ...named,
          type: "unsupported",
          reason: "client_access",
        }),
        viaHttpBaseUrl: "https://t3.example.com/",
      }),
    ).toEqual(["forward_unsupported:client_access", 2]);
    expect(
      await reasonOf({
        requestForwardPairing: async () => ({
          ...named,
          type: "credential",
          path: "/peers/environment-vm/",
          credential: "FORWARD",
          expiresAt: DateTime.makeUnsafe(0),
          scopes: [],
        }),
        viaHttpBaseUrl: "https://t3.example.com/peers/other/",
      }),
    ).toEqual(["via_is_forward", 2]);
  });

  it("counts the addresses it tried", async () => {
    expect(
      await reasonOf({
        requestPairing: async () => ({ ...credential, urls: [] }),
        requestForwardPairing: async () => null,
        viaHttpBaseUrl: "https://t3.example.com/",
      }),
    ).toEqual(["forward_null", 0]);
  });

  it("says when the linking environment gave no pairing at all", async () => {
    expect(await press({ requestPairing: async () => null })).toMatchObject({
      type: "manual",
      reason: "pairing_null",
    });
  });
});

describe("reportLinkedConnectOutcome", () => {
  const via = EnvironmentId.make("environment-linking");
  const sent = (outcome: LinkedEnvironmentConnection) => {
    const reports: Array<[ErrorReport, EnvironmentId | undefined]> = [];
    installClientErrorReporting({
      enabled: () => true,
      setActive: () => {},
      report: (report, environmentId) => reports.push([report, environmentId]),
      observe: () => {},
    });
    reportLinkedConnectOutcome(outcome, via);
    return reports;
  };

  it("warns once per press with only the reason code in the message", () => {
    const reports = sent({
      type: "unreachable",
      label: "Linked Machine",
      reason: "forward_unsupported:client_access",
      probes: 3,
    });
    expect(reports).toHaveLength(1);
    const [report, environmentId] = reports[0]!;
    expect(environmentId).toBe(via);
    expect(report).toMatchObject({
      kind: "linked-connect",
      level: "warning",
      state: true,
      message: "linked connect unreachable: forward_unsupported:client_access",
    });
    expect(scrubReportText(report.message ?? "")).toBe(report.message);
    expect(JSON.stringify(report)).not.toContain("Linked Machine");
    expect(JSON.stringify(report)).not.toContain("environment-");
  });

  it("reports a pairing the linking environment never gave, and nothing else", () => {
    expect(sent({ type: "manual", label: "VM", host: null, reason: "pairing_null" })).toHaveLength(
      1,
    );
    expect(sent({ type: "manual", label: "VM", host: "http://vm" })).toEqual([]);
    expect(sent({ type: "connected" })).toEqual([]);
    expect(sent({ type: "forward_code", label: "VM", refused: false })).toEqual([]);
  });
});

describe("waitForPresent", () => {
  it("answers at once with what is there, and waits for what is not", async () => {
    vi.useFakeTimers();
    try {
      let value: string | null = null;
      const listeners = new Set<() => void>();
      const subscribe = (notify: () => void) => {
        listeners.add(notify);
        return () => listeners.delete(notify);
      };
      const read = () => value;
      value = "now";
      expect(await waitForPresent(read, subscribe)).toBe("now");

      value = null;
      const late = waitForPresent(read, subscribe);
      await vi.advanceTimersByTimeAsync(1_000);
      value = "http://linking.example";
      for (const notify of listeners) notify();
      expect(await late).toBe("http://linking.example");
      expect(listeners.size).toBe(0);

      value = null;
      const never = waitForPresent(read, subscribe);
      await vi.advanceTimersByTimeAsync(LINKED_VIA_WAIT_MS);
      expect(await never).toBeNull();
      expect(listeners.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("connectLinkedThread", () => {
  const via = EnvironmentId.make("environment-linking");
  const target = {
    viaEnvironmentId: via,
    environmentId: EnvironmentId.make("environment-vm"),
    label: "VM",
  };
  const named = { environmentId: target.environmentId, label: "VM" };
  const pairing: PeerLinkClientPairingResult = {
    type: "credential",
    ...named,
    urls: ["http://lan.example:3773"],
    credential: "ONE-TIME",
    expiresAt: DateTime.makeUnsafe(0),
  };
  const run = (overrides: Partial<Parameters<typeof connectLinkedThread>[0]> = {}) => {
    const asked: Array<{ environmentId: string; pairingCode?: string }> = [];
    const reports: ErrorReport[] = [];
    installClientErrorReporting({
      enabled: () => true,
      setActive: () => {},
      report: (report) => reports.push(report),
      observe: () => {},
    });
    const outcome = connectLinkedThread({
      target,
      mayPair: true,
      viaHttpBaseUrl: async () => "https://t3.example.com/",
      pairClient: async () => ({ _tag: "Success", value: pairing }),
      pairForward: async ({ input }) => {
        asked.push(input);
        return input.pairingCode === "GOOD"
          ? {
              _tag: "Success",
              value: {
                ...named,
                type: "credential",
                path: "/peers/environment-vm/",
                credential: "FORWARD",
                expiresAt: DateTime.makeUnsafe(0),
                scopes: [],
              },
            }
          : {
              _tag: "Success",
              value: {
                ...named,
                type: "unsupported",
                reason: input.pairingCode === undefined ? "needs_code" : "code_refused",
              },
            };
      },
      reaches: async () => false,
      pair: async () => true,
      ...overrides,
    });
    return { outcome, asked, reports };
  };

  it("gives the pairing code to the linking environment and shows a refused one as refused", async () => {
    expect(await run().outcome).toEqual({ type: "forward_code", label: "VM", refused: false });
    const refused = run({ forwardPairingCode: "WRONG" });
    expect(await refused.outcome).toEqual({ type: "forward_code", label: "VM", refused: true });
    expect(refused.asked.map((input) => input.pairingCode)).toContain("WRONG");
    const good = run({ forwardPairingCode: "GOOD" });
    expect(await good.outcome).toEqual({ type: "connected" });
    expect(good.asked).toEqual([{ environmentId: "environment-vm", pairingCode: "GOOD" }]);
  });

  it("reports an unreachable press once, through the linking environment", async () => {
    const press = run({ viaHttpBaseUrl: async () => null });
    expect(await press.outcome).toMatchObject({ type: "unreachable", reason: "no_via_url" });
    expect(press.reports).toHaveLength(1);
    expect(press.reports[0]?.message).toBe("linked connect unreachable: no_via_url");
  });

  it("does not ask the linking environment for a pairing the client may not have", async () => {
    const press = run({ mayPair: false });
    expect(await press.outcome).toMatchObject({ type: "manual", reason: "permission" });
    expect(press.asked).toEqual([]);
  });
});

it("keeps a relayed handoff read-only until the client can operate the source", async () => {
  const { handoffRequestDisplay, handoffRequestTarget } = await import("./handoffRequest.ts");
  const pending = { handoffStatus: "pending" } as const;
  expect(handoffRequestDisplay(pending, "local", false)).toEqual({
    kind: "blocked",
    label: "Read-only",
  });
  expect(handoffRequestDisplay(pending, "local", true)).toEqual({ kind: "pending" });
  expect(handoffRequestDisplay(pending, "inherited", true).kind).toBe("pending-elsewhere");
  const revoked = {
    environmentId: EnvironmentId.make("destination"),
    reason: "The linked environment no longer accepts this link. It may have been revoked there.",
  };
  expect(handoffRequestTarget([revoked], revoked.environmentId)).toBeUndefined();
});

it("keeps a forwarding challenge on the linked thread and avoids empty host forms", async () => {
  const { linkedConnectState } = await import("./linkedThread.ts");
  expect(linkedConnectState({ type: "forward_code", label: "Laptop", refused: false })).toEqual({
    phase: "code",
    label: "Laptop",
  });
  expect(linkedConnectState({ type: "forward_code", label: "Laptop", refused: true }).phase).toBe(
    "code_refused",
  );
  expect(
    linkedConnectState({ type: "manual", label: "Laptop", host: null, reason: "pairing_null" })
      .phase,
  ).toBe("failed");
  expect(
    linkedConnectState({ type: "manual", label: "Laptop", host: "https://example.test" }).phase,
  ).toBe("manual");
  expect(
    linkedConnectState({
      type: "unreachable",
      label: "Laptop",
      reason: "forward_unsupported:client_access",
      probes: 0,
    }).phase,
  ).toBe("blocked");
});

it("only offers a destination pull for the idle source's own matching pending request", () => {
  const row = v2MessageRow("move", 1);
  if (row.item.type !== "user_message") throw new Error("Expected a message fixture");
  const target = {
    viaEnvironmentId: EnvironmentId.make("destination"),
    environmentId: EnvironmentId.make("source"),
    threadId: row.sourceThreadId,
  };
  const item = {
    ...row.item,
    type: "handoff_request",
    handoffStatus: "pending",
    environmentId: target.viaEnvironmentId,
  } as const;
  const proposal = { ...row, item };
  const projection = { ...v2Projection, visibleTurnItems: [proposal] };
  expect(linkedHandoffProposal(projection, target)).toEqual(item);
  expect(
    linkedHandoffProposal(projection, { ...target, viaEnvironmentId: EnvironmentId.make("other") }),
  ).toBeUndefined();
  expect(
    linkedHandoffProposal(
      { ...projection, visibleTurnItems: [{ ...proposal, visibility: "inherited" }] },
      target,
    ),
  ).toBeUndefined();
  expect(
    linkedHandoffProposal(
      {
        ...projection,
        visibleTurnItems: [{ ...proposal, item: { ...item, handoffStatus: "declined" } }],
      },
      target,
    ),
  ).toBeUndefined();
  expect(
    linkedHandoffProposal(
      { ...projection, thread: { ...projection.thread, archivedAt: v2Now } },
      target,
    ),
  ).toBeUndefined();
});

it("pins the destination effort and refuses stale model or effort choices", () => {
  const selection = { instanceId: ProviderInstanceId.make("destination"), model: "gpt-6.3-astra" };
  const effort = {
    type: "select",
    id: "reasoningEffort",
    label: "Effort",
    currentValue: "medium",
    options: [{ id: "medium", label: "Medium" }],
  } as const;
  const model = {
    slug: selection.model,
    name: "GPT-6.3 Astra",
    isCustom: false,
    capabilities: { optionDescriptors: [effort] },
  };
  const medium = { ...selection, options: [{ id: effort.id, value: "medium" }] };
  expect(linkedHandoffModel(selection, [model])).toEqual(medium);
  expect(linkedHandoffModel(medium, [])).toBeNull();
  expect(linkedHandoffModel(medium, [{ ...model, capabilities: null }])).toBeNull();
  expect(
    linkedHandoffModel(medium, [
      {
        ...model,
        capabilities: {
          optionDescriptors: [{ ...effort, options: [{ id: "high", label: "High" }] }],
        },
      },
    ]),
  ).toBeNull();
});
