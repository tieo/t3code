import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as NetService from "@t3tools/shared/Net";
import * as Clock from "effect/Clock";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";
import * as TestConsole from "effect/testing/TestConsole";

import { AcpMcpBridgeError } from "../mcp/AcpMcpStdioBridge.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";
import { providersCommand } from "./providers.ts";
import { ThreadToolSessionConnector } from "./thread.ts";
import * as Command from "effect/cli/Command";

interface Call {
  readonly session: number;
  readonly tool: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly at: number;
  readonly reply: Deferred.Deferred<unknown, AcpMcpBridgeError>;
}

const readout = (revision: string) => ({
  structuredContent: { revision, providers: [] },
});
const linkDown = {
  isError: true,
  content: [{ type: "text", text: "The linked environment did not answer." }],
};

/** Runs `t3 providers` against scripted MCP sessions; each tool call waits for the test's reply. */
const watching = Effect.fn(function* (argv: ReadonlyArray<string>) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-providers-watch-" });
  yield* persistServerRuntimeState({
    path: path.join(baseDir, "userdata", "server-runtime.json"),
    state: yield* makePersistedServerRuntimeState({
      config: { host: "127.0.0.1", devUrl: undefined },
      port: 3_773,
    }),
  });
  const calls = yield* Queue.unbounded<Call>();
  let sessions = 0;
  const connectSession: typeof ThreadToolSessionConnector.Service = () =>
    Effect.sync(() => {
      const session = ++sessions;
      return {
        call: (tool: string, args: Readonly<Record<string, unknown>>) =>
          Effect.gen(function* () {
            const reply = yield* Deferred.make<unknown, AcpMcpBridgeError>();
            const at = yield* Clock.currentTimeMillis;
            yield* Queue.offer(calls, { session, tool, args, at, reply });
            return yield* Deferred.await(reply);
          }),
      };
    });
  const fiber = yield* Effect.forkChild(
    Command.runWith(providersCommand, { version: "0.0.0" })([...argv, "--base-dir", baseDir]).pipe(
      Effect.provideService(ThreadToolSessionConnector, connectSession),
    ),
  );
  yield* Effect.addFinalizer(() => Fiber.interrupt(fiber));
  const next = Effect.raceFirst(
    Queue.take(calls),
    Fiber.join(fiber).pipe(Effect.andThen(Effect.die("t3 providers ended while watching"))),
  );
  const lines = Effect.map(TestConsole.logLines, (logged) =>
    logged.map((line) => JSON.parse(String(line)) as Record<string, unknown>),
  );
  return { next, lines };
});

const services = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  NetService.layer,
  FetchHttpClient.layer,
  ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
);

it.effect("--watch --environment streams a snapshot, then one line per change", () =>
  Effect.gen(function* () {
    const { next, lines } = yield* watching(["--watch", "--json", "--environment", "env-1"]);
    const first = yield* next;
    assert.strictEqual(first.tool, "t3_providers_read");
    assert.deepStrictEqual(first.args, { environmentId: "env-1" });
    yield* Deferred.succeed(first.reply, readout("rev-a"));
    const second = yield* next;
    assert.deepStrictEqual(second.args, { environmentId: "env-1", after: "rev-a" });
    // The same revision answered again is no change.
    yield* Deferred.succeed(second.reply, readout("rev-a"));
    yield* TestClock.adjust("20 seconds");
    const third = yield* next;
    yield* Deferred.succeed(third.reply, readout("rev-b"));
    yield* next;
    assert.deepStrictEqual(yield* lines, [
      { environmentId: "env-1", revision: "rev-a", providers: [] },
      { environmentId: "env-1", revision: "rev-b", providers: [] },
    ]);
  }).pipe(Effect.scoped, Effect.provide(services)),
);

it.effect("a dropped link prints one unreachable line, then a fresh snapshot", () =>
  Effect.gen(function* () {
    const { next, lines } = yield* watching(["--watch", "--environment", "env-1"]);
    yield* Deferred.succeed((yield* next).reply, readout("rev-a"));
    yield* Deferred.succeed((yield* next).reply, linkDown);
    yield* TestClock.adjust("5 seconds");
    yield* Deferred.succeed((yield* next).reply, linkDown);
    yield* TestClock.adjust("10 seconds");
    const after = yield* next;
    assert.deepStrictEqual(after.args, { environmentId: "env-1" });
    yield* Deferred.succeed(after.reply, readout("rev-a"));
    yield* next;
    assert.deepStrictEqual(yield* lines, [
      { environmentId: "env-1", revision: "rev-a", providers: [] },
      { environmentId: "env-1", unreachable: "The linked environment did not answer." },
      { environmentId: "env-1", revision: "rev-a", providers: [] },
    ]);
  }).pipe(Effect.scoped, Effect.provide(services)),
);

it.effect("an answer later than the read timeout reads as unreachable", () =>
  Effect.gen(function* () {
    const { next, lines } = yield* watching(["--watch", "--environment", "env-1"]);
    yield* Deferred.succeed((yield* next).reply, readout("rev-a"));
    const held = yield* next;
    yield* TestClock.adjust("50 seconds");
    const retried = yield* next;
    assert.isAtLeast(retried.at - held.at, 45_000);
    // The late answer to the abandoned read prints nothing.
    yield* Deferred.succeed(held.reply, readout("rev-late"));
    yield* Deferred.succeed(retried.reply, readout("rev-b"));
    yield* next;
    const printed = yield* lines;
    assert.strictEqual(printed.length, 3);
    assert.strictEqual(printed[1]?.environmentId, "env-1");
    assert.isString(printed[1]?.unreachable);
    assert.deepStrictEqual(printed[2], {
      environmentId: "env-1",
      revision: "rev-b",
      providers: [],
    });
  }).pipe(Effect.scoped, Effect.provide(services)),
);

it.effect("a server that answers an unchanged readout at once is read at most every 20 s", () =>
  Effect.gen(function* () {
    const { next } = yield* watching(["--watch", "--environment", "env-1"]);
    let previous = yield* next;
    yield* Deferred.succeed(previous.reply, readout("rev-a"));
    for (let read = 0; read < 3; read++) {
      const call = yield* next;
      if (read > 0) assert.isAtLeast(call.at - previous.at, 20_000);
      yield* Deferred.succeed(call.reply, readout("rev-a"));
      previous = call;
      if (read < 2) yield* TestClock.adjust("20 seconds");
    }
  }).pipe(Effect.scoped, Effect.provide(services)),
);

it.effect("a restart of this server ends no watch: it signs in again and starts over", () =>
  Effect.gen(function* () {
    const { next, lines } = yield* watching(["--watch", "--environment", "env-1"]);
    const first = yield* next;
    yield* Deferred.succeed(first.reply, readout("rev-a"));
    yield* Deferred.fail(
      (yield* next).reply,
      new AcpMcpBridgeError({ message: "gone", status: 404 }),
    );
    yield* TestClock.adjust("5 seconds");
    const resumed = yield* next;
    assert.notStrictEqual(resumed.session, first.session);
    assert.deepStrictEqual(resumed.args, { environmentId: "env-1" });
    yield* Deferred.succeed(resumed.reply, readout("rev-a"));
    yield* next;
    const printed = yield* lines;
    assert.strictEqual(printed.length, 3);
    assert.isString(printed[1]?.unreachable);
    assert.deepStrictEqual(printed[2], {
      environmentId: "env-1",
      revision: "rev-a",
      providers: [],
    });
  }).pipe(Effect.scoped, Effect.provide(services)),
);

it.effect("--environment all watches every environment this server links to", () =>
  Effect.gen(function* () {
    const { next, lines } = yield* watching(["--watch", "--environment", "all"]);
    const listed = yield* next;
    assert.strictEqual(listed.tool, "t3_environment_links");
    const link = (environmentId: string) => ({
      environmentId,
      label: environmentId,
      status: "reachable",
      access: "full-access",
      expiresAt: "2027-01-01T00:00:00.000Z",
      lastError: null,
    });
    yield* Deferred.succeed(listed.reply, {
      structuredContent: {
        environmentId: "here",
        links: [link("env-1"), link("env-2"), { ...link("linker-1"), via: "linker" }],
        notListed: "",
      },
    });
    const reads = [yield* next, yield* next];
    assert.deepStrictEqual(reads.map((call) => call.args.environmentId).toSorted(), [
      "env-1",
      "env-2",
    ]);
    for (const call of reads) {
      yield* Deferred.succeed(call.reply, readout(`rev-${String(call.args.environmentId)}`));
    }
    yield* next;
    yield* next;
    assert.deepStrictEqual((yield* lines).map((line) => line.environmentId).toSorted(), [
      "env-1",
      "env-2",
    ]);
  }).pipe(Effect.scoped, Effect.provide(services)),
);
