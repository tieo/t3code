import { environmentBasePath } from "@t3tools/shared/advertisedEndpoint";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as Persistence from "../platform/persistence.ts";
import { subscribeForwards } from "../rpc/client.ts";
import * as ConnectionOnboarding from "./onboarding.ts";
import * as EnvironmentRegistry from "./registry.ts";
import { connectionRoutes, isForwardedRoute } from "./routes.ts";
import * as EnvironmentSupervisor from "./supervisor.ts";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PeerLinkForward, PeerLinkForwardPairingResult } from "@t3tools/contracts/peerLink";

type PairForward = (
  viaEnvironmentId: EnvironmentId,
  environmentId: EnvironmentId,
) => Effect.Effect<PeerLinkForwardPairingResult, "client_access" | "failed">;

/** Why a linked environment a connected one forwards could not be added on its own. */
export interface ForwardAdoptionFailure {
  readonly viaEnvironmentId: EnvironmentId;
  readonly label: string;
  /** The forward's own answer, or "failed" when pairing at it did not work. */
  readonly reason:
    | Extract<PeerLinkForwardPairingResult, { type: "unsupported" }>["reason"]
    | "failed";
  readonly detail: string | null;
}

/**
 * The linked environments each connected environment forwards to this client, and the step that
 * pairs this client at one of those forwards.
 */
export class LinkedEnvironmentForwards extends Context.Service<
  LinkedEnvironmentForwards,
  {
    readonly platformReady: Deferred.Deferred<void>;
    readonly removed: Persistence.ConnectionTargetStore["Service"]["listRemoved"];
    /** What `viaEnvironmentId` forwards to this client, listed again on each connection there. */
    readonly listed: (
      viaEnvironmentId: EnvironmentId,
    ) => Stream.Stream<ReadonlyArray<PeerLinkForward>>;
    /**
     * Pairs at `viaEnvironmentId`'s forward and saves the environment, unless it was saved or
     * removed on this device meanwhile.
     */
    readonly connect: (
      viaEnvironmentId: EnvironmentId,
      forward: PeerLinkForward,
      pair: PairForward,
    ) => Effect.Effect<void, ForwardAdoptionFailure>;
    /** Environments whose last automatic add failed, until one is saved. */
    readonly failures: SubscriptionRef.SubscriptionRef<
      ReadonlyMap<EnvironmentId, ForwardAdoptionFailure>
    >;
  }
>()("@t3tools/client-runtime/connection/forwards/LinkedEnvironmentForwards") {}

const make = Effect.gen(function* () {
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  const platformReady = yield* Deferred.make<void>();
  const { listRemoved: removed } = yield* Persistence.ConnectionTargetStore;
  const onboarding = yield* ConnectionOnboarding.ConnectionOnboarding;
  const failures = yield* SubscriptionRef.make<ReadonlyMap<EnvironmentId, ForwardAdoptionFailure>>(
    new Map(),
  );

  const listed: LinkedEnvironmentForwards["Service"]["listed"] = (viaEnvironmentId) =>
    registry
      .followStream(
        viaEnvironmentId,
        subscribeForwards({
          // Either way the listing waits for the next connection, where it is asked again.
          onExpectedFailure: (cause) =>
            Effect.logWarning("Could not list the environments a connected one forwards.", {
              viaEnvironmentId,
              cause: Cause.pretty(cause),
            }),
          onDefect: (cause) =>
            Effect.logWarning("Could not list the environments a connected one forwards.", {
              viaEnvironmentId,
              cause: Cause.pretty(cause),
            }),
        }),
      )
      .pipe(
        Stream.map(({ forwards }) => forwards),
        Stream.catchCause((cause) =>
          Stream.fromEffect(
            Effect.logWarning("Stopped listing the environments a connected one forwards.", {
              viaEnvironmentId,
              cause: Cause.pretty(cause),
            }),
          ).pipe(Stream.drain),
        ),
      );

  const connect: LinkedEnvironmentForwards["Service"]["connect"] = Effect.fn(
    "LinkedEnvironmentForwards.connect",
  )(function* (viaEnvironmentId, forward, pair) {
    const failed = (reason: ForwardAdoptionFailure["reason"], detail: string | null = null) =>
      Effect.fail<ForwardAdoptionFailure>({
        viaEnvironmentId,
        label: forward.label,
        reason,
        detail,
      });
    const asked = yield* registry
      .run(
        viaEnvironmentId,
        Effect.gen(function* () {
          const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
          const prepared = Option.getOrNull(yield* SubscriptionRef.get(supervisor.prepared));
          // A client that reaches it through a forward itself cannot reach its forwards.
          if (
            prepared === null ||
            environmentBasePath(new URL(prepared.httpBaseUrl).pathname) !== "/"
          ) {
            return null;
          }
          const pairing = yield* pair(viaEnvironmentId, forward.environmentId);
          if (Option.getOrNull(yield* SubscriptionRef.get(supervisor.prepared)) !== prepared) {
            return null;
          }
          return { pairing, origin: new URL(prepared.httpBaseUrl).origin };
        }),
      )
      .pipe(Effect.catch((error) => failed(typeof error === "string" ? error : "failed")));
    if (asked === null) return;
    const { pairing, origin } = asked;
    if (pairing.type === "unsupported") return yield* failed(pairing.reason);
    yield* onboarding
      .registerPairing({
        host: new URL(pairing.path, origin).toString(),
        pairingCode: pairing.credential,
        expectedEnvironmentId: forward.environmentId,
        onlyIfNew: true,
      })
      .pipe(Effect.catch((error) => failed("failed", error.message)));
  });

  return LinkedEnvironmentForwards.of({ listed, connect, failures, platformReady, removed });
});

export const layer = Layer.effect(LinkedEnvironmentForwards, make);

/**
 * Saves every linked environment a connected one forwards to this client, so a client of the
 * environment that links the user's machines shows all of them with no step of its own. Each listing can retry a failure.
 * One saved already, over any route, or removed on this device
 * is left alone, so removing it from a client keeps it away there.
 */
export const adoptForwardedEnvironments = Effect.fn("connection.adoptForwardedEnvironments")(
  function* (pair: PairForward) {
    const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
    const forwards = yield* LinkedEnvironmentForwards;
    yield* Deferred.await(forwards.platformReady);
    const followed = yield* FiberMap.make<EnvironmentId>();
    const locks = new Map<EnvironmentId, Semaphore.Semaphore>();
    // Two connected environments can forward the same one; it is paired once.
    const lockFor = (id: EnvironmentId) => {
      const current = locks.get(id);
      if (current) return current;
      const lock = Semaphore.makeUnsafe(1);
      locks.set(id, lock);
      return lock;
    };

    const clearFailure = (environmentId: EnvironmentId) =>
      SubscriptionRef.update(forwards.failures, (current) => {
        if (!current.has(environmentId)) return current;
        const next = new Map(current);
        next.delete(environmentId);
        return next;
      });

    const adopt = Effect.fn("connection.adoptForwardedEnvironments.adopt")(function* (
      viaEnvironmentId: EnvironmentId,
      forward: PeerLinkForward,
    ) {
      const environmentId = forward.environmentId;
      if ((yield* SubscriptionRef.get(registry.entries)).has(environmentId)) return;
      const removed = yield* forwards.removed.pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not read the environments removed on this device.", {
            error,
          }).pipe(Effect.as(null)),
        ),
      );
      // Unknown which were removed: none is added rather than one the user removed.
      if (removed === null) return;
      if (removed.includes(environmentId)) return;
      yield* forwards.connect(viaEnvironmentId, forward, pair).pipe(
        Effect.timeoutOrElse({
          duration: "20 seconds",
          orElse: () =>
            Effect.fail<ForwardAdoptionFailure>({
              viaEnvironmentId,
              label: forward.label,
              reason: "failed",
              detail: null,
            }),
        }),
        Effect.andThen(clearFailure(environmentId)),
        Effect.catch((failure) =>
          Effect.logWarning("Could not add an environment a connected one forwards.", {
            environmentId,
            ...failure,
          }).pipe(
            Effect.andThen(
              SubscriptionRef.update(forwards.failures, (current) =>
                new Map(current).set(environmentId, failure),
              ),
            ),
          ),
        ),
      );
    });

    yield* SubscriptionRef.changes(registry.entries).pipe(
      Stream.runForEach(
        Effect.fnUntraced(function* (entries) {
          for (const environmentId of entries.keys()) yield* clearFailure(environmentId);
          // Only an environment this client reaches at an address of its own forwards to it.
          const hubs = new Set(
            [...entries.values()]
              .filter((entry) => connectionRoutes(entry).some((route) => !isForwardedRoute(route)))
              .map((entry) => entry.target.environmentId),
          );
          const gone = [...followed].flatMap(([environmentId]) =>
            hubs.has(environmentId) ? [] : [environmentId],
          );
          for (const environmentId of gone) yield* FiberMap.remove(followed, environmentId);
          for (const viaEnvironmentId of hubs) {
            yield* FiberMap.run(
              followed,
              viaEnvironmentId,
              forwards
                .listed(viaEnvironmentId)
                .pipe(
                  Stream.runForEach((listed) =>
                    Effect.forEach(
                      listed,
                      (forward) =>
                        lockFor(forward.environmentId).withPermits(1)(
                          adopt(viaEnvironmentId, forward),
                        ),
                      { concurrency: 4, discard: true },
                    ),
                  ),
                ),
              { onlyIfMissing: true },
            );
          }
        }),
      ),
    );
  },
);
