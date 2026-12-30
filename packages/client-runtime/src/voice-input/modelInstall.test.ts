import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import * as Fiber from "effect/Fiber";

import { BearerConnectionTarget, type PreparedConnection } from "../connection/model.ts";
import {
  ensureEnvironmentSpeechModel,
  speechModelInstallFraction,
  type SpeechModelInstallProgress,
} from "./modelInstall.ts";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";

const ID = EnvironmentId.make("environment-1");
const PREPARED: PreparedConnection = {
  environmentId: ID,
  label: "Host",
  httpBaseUrl: "https://host.example.test",
  socketUrl: "wss://host.example.test/ws",
  httpAuthorization: { _tag: "Bearer", token: "token" },
  target: new BearerConnectionTarget({ environmentId: ID, label: "Host", connectionId: "c1" }),
};

const status = (fields: Record<string, unknown>) => ({
  supported: true,
  state: "missing-model",
  modelId: "default",
  model: "Default",
  size: 100,
  supportsStreaming: false,
  supportsTranslation: false,
  acceleration: "auto",
  benchmarkTier: "cpu",
  modelUnloadTimeout: "min_15",
  gpuDevices: [],
  ...fields,
});
const installing = (downloaded: number, fields: Record<string, unknown> = {}) =>
  status({
    install: {
      modelId: "default",
      model: "Default",
      size: 100,
      phase: "downloading",
      downloaded,
      ...fields,
    },
  });

/** Answers the install request, then each status poll, from `script`; the last entry repeats. */
const run = (script: ReadonlyArray<unknown>, posts: string[] = []) => {
  let polls = 0;
  const client = HttpClient.make((request) => {
    const path = new URL(request.url).pathname;
    posts.push(`${request.method} ${path}`);
    const answer =
      request.method === "POST" ? script[0] : script[Math.min(++polls, script.length - 1)];
    return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(answer)));
  });
  const progress: SpeechModelInstallProgress[] = [];
  const result = ensureEnvironmentSpeechModel(PREPARED, (value) => progress.push(value)).pipe(
    Effect.provideService(HttpClient.HttpClient, client),
  );
  return { result, progress };
};

describe("ensureEnvironmentSpeechModel", () => {
  it.effect(
    "starts the install, follows the environment's progress, and ends on a ready model",
    () =>
      Effect.gen(function* () {
        const posts: string[] = [];
        const { result, progress } = run(
          [
            installing(0),
            installing(40),
            installing(90, { phase: "verifying" }),
            status({ state: "ready" }),
          ],
          posts,
        );
        const fiber = yield* Effect.forkChild(result);
        yield* TestClock.adjust("10 seconds");
        expect(yield* Fiber.join(fiber)).toMatchObject({ state: "ready" });
        expect(posts[0]).toBe("POST /api/voice/models/install");
        expect(posts.slice(1).every((entry) => entry === "GET /api/voice/status")).toBe(true);
        expect(progress.map(({ phase, downloaded }) => [phase, downloaded])).toEqual([
          ["starting", 0],
          ["downloading", 0],
          ["downloading", 40],
          ["verifying", 90],
        ]);
      }),
  );

  it.effect("returns at once when the model is already installed", () =>
    Effect.gen(function* () {
      const { result } = run([status({ state: "ready" })]);
      expect(yield* result).toMatchObject({ state: "ready" });
    }),
  );

  it.effect.each([
    ["offline", "internet connection"],
    ["no-space", "no room"],
    ["verification", "checksum"],
    ["rejected", "refused"],
  ] as const)("fails with the environment's reason: %s", ([failure, text]) =>
    Effect.gen(function* () {
      const { result } = run([installing(10), installing(10, { phase: "failed", failure })]);
      const fiber = yield* Effect.forkChild(Effect.flip(result));
      yield* TestClock.adjust("5 seconds");
      const error = yield* Fiber.join(fiber);
      expect(error.message).toContain(text);
    }),
  );

  it.effect("gives up when the environment never reports an install", () =>
    Effect.gen(function* () {
      const { result } = run([status({})]);
      const fiber = yield* Effect.forkChild(Effect.flip(result));
      yield* TestClock.adjust("30 seconds");
      expect((yield* Fiber.join(fiber)).message).toContain("could not be installed");
    }),
  );

  it("measures progress as a share, unknown while no size is reported", () => {
    const base = { phase: "downloading", model: null, replaces: null } as const;
    expect(speechModelInstallFraction({ ...base, downloaded: 25, size: 100 })).toBe(0.25);
    expect(speechModelInstallFraction({ ...base, downloaded: 0, size: 0 })).toBeNull();
  });
});
