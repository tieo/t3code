import { OrchestratorMcpFailure, ThreadId } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import { FetchHttpClient } from "effect/http";
import { NodeHttpServer } from "@effect/platform-node";

import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import * as LinkerInbound from "./LinkerInbound.ts";
import * as PeerLinks from "./PeerLinks.ts";
import {
  descriptorOf,
  layerLinkingEnvironment,
  linkTo,
  servePeer,
  type ServedPeer,
} from "./PeerLinks.testkit.ts";

/** Each test runs its servers on sockets of its own. */
const inServer = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.scoped(effect).pipe(Effect.provide(NodeHttpServer.layerTest));

const home = descriptorOf("environment-home", "Home");
const laptop = descriptorOf("environment-laptop", "Laptop");
const openThread = ThreadId.make("thread:open");
const otherThread = ThreadId.make("thread:other");
const archivedThread = ThreadId.make("thread:archived");
const senderThread = "thread:laptop-agent";

const shell = (archivedAt: unknown) => ({ projectId: "project:p", deletedAt: null, archivedAt });

/** The home environment, which linked the laptop: its threads are a recording, nothing real runs. */
const makeHome = Effect.gen(function* () {
  const sent = yield* Ref.make<ReadonlyArray<Record<string, unknown>>>([]);
  const mocks = Layer.mergeAll(
    Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadShell: (id: ThreadId) =>
        Effect.succeed(
          id === openThread || id === otherThread
            ? (shell(null) as never)
            : id === archivedThread
              ? (shell("2026-01-01T00:00:00.000Z") as never)
              : null,
        ),
      sendToThread: (input) =>
        Ref.update(sent, (all) => [...all, input as unknown as Record<string, unknown>]).pipe(
          Effect.as({
            message: { id: "message:x" },
            run: { id: "run:x", status: "running" },
            delivery: "started",
          } as never),
        ),
    }),
    Layer.mock(ThreadSearch.ThreadSearch)({
      searchThreads: () =>
        Effect.succeed({
          matches: [
            { threadId: openThread, projectId: "project:p", title: "Open", source: "title" },
            { threadId: otherThread, projectId: "project:p", title: "Other", source: "title" },
            {
              threadId: otherThread,
              projectId: "project:p",
              title: "Other",
              source: "user",
              snippet: "secret text",
            },
          ] as never,
        }),
    }),
  );
  const context = yield* LinkerInbound.layerWithoutPulling.pipe(
    Layer.provideMerge(layerLinkingEnvironment(home)),
    Layer.provide(mocks),
    Layer.provide(FetchHttpClient.layer),
    Layer.build,
  );
  return {
    sent,
    links: Context.get(context, PeerLinks.PeerLinks),
    inbound: Context.get(context, LinkerInbound.LinkerInbound),
  };
});

/** The laptop's session of the link, which only the link's own pull may use. */
const sessionOf = (laptopServer: ServedPeer) =>
  laptopServer.linkedSessions.pipe(Effect.map((sessions) => sessions[0]!.sessionId));

const hello = (laptopServer: ServedPeer, accepting: boolean) =>
  Effect.gen(function* () {
    yield* laptopServer.outbox.pull(
      {
        sessionId: yield* sessionOf(laptopServer),
        environmentId: home.environmentId,
        label: "Home",
      },
      { accepting, waitMs: 0, max: 10 },
    );
  });

const setup = Effect.gen(function* () {
  const laptopServer = yield* servePeer(laptop, Layer.empty);
  const homeServer = yield* makeHome;
  const link = yield* linkTo(homeServer.links, laptopServer);
  return { laptopServer, ...homeServer, link: { environmentId: link.environmentId, label: "Laptop" } };
});

const sendMessage = (id: string, threadId: string, message = "hello") => ({
  id,
  operation: "send",
  payload: { threadId, message },
  sender: { threadId: senderThread as never, title: "Laptop agent" },
});

it.live("a link that was never switched on refuses every message and touches no thread", () =>
  inServer(
    Effect.gen(function* () {
      const { laptopServer, inbound, sent, link } = yield* setup;
      const outcome = yield* inbound.handle(link, sendMessage("m1", openThread));
      expect(outcome).toEqual({ state: "rejected", reason: LinkerInbound.REFUSED.switchOff });
      expect(yield* Ref.get(sent)).toEqual([]);

      // The laptop hears it at once: a hello with the switch off, then a send is refused there.
      yield* hello(laptopServer, false);
      const refused = yield* laptopServer.outbox
        .submit({
          environmentId: home.environmentId,
          operation: "send",
          payload: { threadId: openThread, message: "hi" },
          requestId: "lo-1",
        })
        .pipe(Effect.flip);
      expect(refused).toBeInstanceOf(OrchestratorMcpFailure);
      expect(refused.code).toBe("capability_denied");
    }),
  ),
);

it.live("a pull from a link whose switch is on delivers to the thread, naming the laptop's thread", () =>
  inServer(
    Effect.gen(function* () {
      const { laptopServer, inbound, sent, link } = yield* setup;
      yield* inbound.set({ environmentId: link.environmentId, enabled: true, threadIds: [] });
      yield* hello(laptopServer, true);
      const submitted = yield* laptopServer.outbox
        .submit({
          environmentId: home.environmentId,
          operation: "send",
          payload: { threadId: openThread, message: "from the laptop" },
          sender: { threadId: senderThread, title: "Laptop agent" },
          requestId: "lo-2",
        })
        .pipe(Effect.forkChild);
      yield* Effect.sleep(Duration.millis(100));
      expect((yield* inbound.pullNow(link)).brought).toBe(true);
      const result = yield* Fiber.join(submitted);
      expect(result).toMatchObject({ state: "delivered", result: { threadId: openThread } });
      const [delivered] = yield* Ref.get(sent);
      expect(delivered).toMatchObject({
        threadId: openThread,
        text: "from the laptop",
        linkedSender: {
          environmentId: laptop.environmentId,
          threadId: senderThread,
          title: "Laptop agent",
        },
      });
    }),
  ),
);

it.live("a message handled twice is delivered once and answers the same outcome", () =>
  inServer(
    Effect.gen(function* () {
      const { inbound, sent, link } = yield* setup;
      yield* inbound.set({ environmentId: link.environmentId, enabled: true, threadIds: [] });
      const first = yield* inbound.handle(link, sendMessage("m2", openThread));
      const again = yield* inbound.handle(link, sendMessage("m2", openThread));
      expect(again).toEqual(first);
      expect(yield* Ref.get(sent)).toHaveLength(1);
    }),
  ),
);

it.live("only sending and title search exist; anything else, a missing or archived thread, an outside thread and an oversize message are refused", () =>
  inServer(
    Effect.gen(function* () {
      const { inbound, sent, link } = yield* setup;
      yield* inbound.set({ environmentId: link.environmentId, enabled: true, threadIds: [openThread] });
      const reasons = yield* Effect.forEach(
        [
          { id: "a", operation: "archive_thread", payload: { threadId: openThread } },
          { id: "b", operation: "interrupt", payload: { threadId: openThread } },
          sendMessage("c", "thread:missing"),
          sendMessage("d", archivedThread),
          sendMessage("e", otherThread),
          sendMessage("f", openThread, "x".repeat(16_001)),
        ],
        (message) => inbound.handle(link, message),
      );
      expect(reasons.map((outcome) => outcome.state)).toEqual(Array(6).fill("rejected"));
      expect(reasons[0]).toMatchObject({ reason: expect.stringContaining("not allowed") });
      // The whitelist is checked before the thread is looked up, so an outside thread is "not allowed".
      expect(reasons[2]).toMatchObject({ reason: LinkerInbound.REFUSED.notAllowedThread });
      expect(reasons[5]).toMatchObject({ reason: LinkerInbound.REFUSED.tooLarge });
      expect(yield* Ref.get(sent)).toEqual([]);

      const search = yield* inbound.handle(link, {
        id: "s",
        operation: "search",
        payload: { query: "o" },
      });
      // Titles only, and only the whitelisted thread, with no message text.
      expect(search).toEqual({
        state: "delivered",
        result: {
          matches: [{ threadId: openThread, projectId: "project:p", title: "Open", source: "title" }],
        },
      });
    }),
  ),
);

it.live("thread existence is checked without a whitelist", () =>
  inServer(
    Effect.gen(function* () {
      const { inbound, link } = yield* setup;
      yield* inbound.set({ environmentId: link.environmentId, enabled: true, threadIds: [] });
      expect(yield* inbound.handle(link, sendMessage("g", "thread:missing"))).toEqual({
        state: "rejected",
        reason: LinkerInbound.REFUSED.noThread,
      });
      expect(yield* inbound.handle(link, sendMessage("h", archivedThread))).toEqual({
        state: "rejected",
        reason: LinkerInbound.REFUSED.archived,
      });
    }),
  ),
);

it.live("a link is limited to 30 messages a minute", () =>
  inServer(
    Effect.gen(function* () {
      const { inbound, sent, link } = yield* setup;
      yield* inbound.set({ environmentId: link.environmentId, enabled: true, threadIds: [] });
      const outcomes = yield* Effect.forEach(
        Array.from({ length: 32 }, (_, index) => index),
        (index) => inbound.handle(link, sendMessage(`r${index}`, openThread)),
      );
      expect(outcomes.filter((outcome) => outcome.state === "delivered")).toHaveLength(30);
      expect(outcomes[31]).toEqual({ state: "rejected", reason: LinkerInbound.REFUSED.rateLimit });
      expect(yield* Ref.get(sent)).toHaveLength(30);
    }),
  ),
);

it.effect("a message waits queued while the linking side is away, and expires after a day", () =>
  inServer(
    Effect.gen(function* () {
      const laptopServer = yield* servePeer(laptop, Layer.empty);
      const homeServer = yield* makeHome;
      yield* linkTo(homeServer.links, laptopServer);
      yield* hello(laptopServer, true);
      const submit = laptopServer.outbox.submit({
        environmentId: home.environmentId,
        operation: "send",
        payload: { threadId: openThread, message: "later" },
        requestId: "lo-q",
      });
      const waiting = yield* submit.pipe(Effect.forkChild);
      yield* TestClock.adjust(Duration.seconds(21));
      expect(yield* Fiber.join(waiting)).toMatchObject({ state: "queued", id: "lo-q", queued: 1 });

      yield* TestClock.adjust(Duration.hours(25));
      yield* laptopServer.outbox.sweep;
      const retry = yield* laptopServer.outbox
        .submit({
          environmentId: home.environmentId,
          operation: "send",
          payload: { threadId: openThread, message: "later" },
          requestId: "lo-q",
        })
        .pipe(Effect.flip);
      expect(retry.message).toContain("did not pick the message up in time");
    }),
  ),
);

it.live("revoking the link drops what was queued and ends the link's pulls", () =>
  inServer(
    Effect.gen(function* () {
      const { laptopServer, inbound, link } = yield* setup;
      yield* inbound.set({ environmentId: link.environmentId, enabled: true, threadIds: [] });
      yield* hello(laptopServer, true);
      const queued = yield* laptopServer.outbox
        .submit({
          environmentId: home.environmentId,
          operation: "send",
          payload: { threadId: openThread, message: "pending" },
          requestId: "lo-r",
        })
        .pipe(Effect.forkChild);
      yield* Effect.sleep(Duration.millis(100));
      yield* laptopServer.auth.revokeSession(yield* sessionOf(laptopServer));
      yield* laptopServer.outbox.sweep;
      const failure = yield* Fiber.join(queued).pipe(Effect.flip);
      expect(failure.message).toContain("revoked");
      // The link's token no longer pulls anything.
      expect(Option.isNone(yield* inbound.pullNow(link).pipe(Effect.option))).toBe(true);
      expect(yield* laptopServer.outbox.isLinker(home.environmentId)).toBe(false);
    }),
  ),
);

it.live("a laptop session cannot read or answer another session's messages", () =>
  inServer(
    Effect.gen(function* () {
      const { laptopServer, inbound, link } = yield* setup;
      yield* inbound.set({ environmentId: link.environmentId, enabled: true, threadIds: [] });
      yield* hello(laptopServer, true);
      yield* laptopServer.outbox
        .submit({
          environmentId: home.environmentId,
          operation: "send",
          payload: { threadId: openThread, message: "mine" },
          requestId: "lo-s",
        })
        .pipe(Effect.forkChild);
      yield* Effect.sleep(Duration.millis(100));
      const stranger = { sessionId: "another-session", environmentId: home.environmentId, label: "x" };
      expect(
        (yield* laptopServer.outbox.pull(stranger, { accepting: true, waitMs: 0, max: 5 })).messages,
      ).toEqual([]);
      expect(
        yield* laptopServer.outbox.ack("another-session", {
          id: "lo-s",
          outcome: { state: "rejected", reason: "no" },
        }),
      ).toEqual({ recorded: false });
    }),
  ),
);
