import * as Option from "effect/Option";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  createSettledThreadPrefetcher,
  settledPrefetchLanded,
  type SettledThreadPrefetcher,
} from "./settledThreadPrefetch.ts";
import {
  EMPTY_ENVIRONMENT_THREAD_STATE,
  ThreadSyncError,
  type EnvironmentThreadState,
} from "./threadState.ts";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";

const environmentId = "env-1" as EnvironmentId;
const liveState: EnvironmentThreadState = { ...EMPTY_ENVIRONMENT_THREAD_STATE, status: "live" };

function makeHarness(options: { readonly maxActive?: number; readonly loadTimeoutMs?: number }): {
  readonly prefetcher: SettledThreadPrefetcher;
  readonly mounted: Set<string>;
  readonly land: (threadId: string) => void;
} {
  const registry = AtomRegistry.make();
  const mounted = new Set<string>();
  const makeSource = () => Atom.make(AsyncResult.success(EMPTY_ENVIRONMENT_THREAD_STATE));
  const sources = new Map<string, ReturnType<typeof makeSource>>();
  const stateAtom = (_environmentId: EnvironmentId, threadId: ThreadId) => {
    let source = sources.get(threadId);
    if (source === undefined) {
      source = makeSource();
      sources.set(threadId, source);
    }
    const inner = source;
    return Atom.make((get) => {
      mounted.add(threadId);
      get.addFinalizer(() => {
        mounted.delete(threadId);
      });
      return get(inner);
    });
  };
  return {
    prefetcher: createSettledThreadPrefetcher({
      registry,
      stateAtom,
      delayMs: 0,
      retryMs: 10,
      pollMs: 10,
      maxActive: options.maxActive ?? 2,
      loadTimeoutMs: options.loadTimeoutMs ?? 30_000,
    }),
    mounted,
    land: (threadId) => {
      const source = sources.get(threadId as ThreadId);
      if (source !== undefined) registry.set(source, AsyncResult.success(liveState));
    },
  };
}

describe("settledPrefetchLanded", () => {
  it("is false while empty and true once live or errored", () => {
    expect(settledPrefetchLanded(EMPTY_ENVIRONMENT_THREAD_STATE)).toBe(false);
    expect(settledPrefetchLanded(liveState)).toBe(true);
    expect(
      settledPrefetchLanded({
        ...EMPTY_ENVIRONMENT_THREAD_STATE,
        error: Option.some(ThreadSyncError.make({})),
      }),
    ).toBe(true);
  });
});

describe("createSettledThreadPrefetcher", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("starts at most maxActive loads and frees the slot when the first page lands", async () => {
    vi.useFakeTimers();
    const { prefetcher, mounted, land } = makeHarness({ maxActive: 1 });
    const releaseA = prefetcher.acquire({ environmentId, threadId: "a" as ThreadId });
    const releaseB = prefetcher.acquire({ environmentId, threadId: "b" as ThreadId });

    await vi.advanceTimersByTimeAsync(1);
    expect([...mounted]).toEqual(["a"]);

    land("a");
    await vi.advanceTimersByTimeAsync(50);
    expect(mounted.has("a")).toBe(true);
    expect(mounted.has("b")).toBe(true);

    releaseA();
    releaseB();
  });

  it("frees the slot after the load timeout even when nothing lands", async () => {
    vi.useFakeTimers();
    const { prefetcher, mounted } = makeHarness({ maxActive: 1, loadTimeoutMs: 100 });
    const releaseA = prefetcher.acquire({ environmentId, threadId: "a" as ThreadId });
    const releaseB = prefetcher.acquire({ environmentId, threadId: "b" as ThreadId });

    await vi.advanceTimersByTimeAsync(200);
    expect(mounted.has("a")).toBe(true);
    expect(mounted.has("b")).toBe(true);

    releaseA();
    releaseB();
  });

  it("never mounts after release before the delay elapses", async () => {
    vi.useFakeTimers();
    const { prefetcher, mounted } = makeHarness({});
    const release = prefetcher.acquire({ environmentId, threadId: "a" as ThreadId });
    release();
    release();

    await vi.advanceTimersByTimeAsync(1_000);
    expect(mounted.size).toBe(0);
  });
});
