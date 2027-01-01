import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { CardReviewSource } from "@t3tools/contracts/cardReview";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import { reportClientError } from "../errorReporting.ts";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import type { AttentionCard, AttentionDeck } from "./attentionDeck.ts";

const ReviewObservation = Schema.Struct({
  environmentId: EnvironmentId,
  input: CardReviewSource,
});
type ReviewObservation = typeof ReviewObservation.Type;

const decodeOutbox = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Array(ReviewObservation)),
);
const observationKey = (entry: ReviewObservation) =>
  JSON.stringify([entry.environmentId, entry.input.cardKey]);

export const cardReviewOutboxFile = "cards-review-outbox.json";

function cardObservation(
  card: AttentionCard,
  reviewEnvironmentId: EnvironmentId,
  surface: CardReviewSource["surface"],
): ReviewObservation {
  const sourceId = card.reviewSource?.id ?? card.threadId;
  return {
    environmentId: reviewEnvironmentId,
    input: {
      cardKey: JSON.stringify([
        card.environmentId,
        card.threadId,
        card.kind,
        sourceId,
        card.reviewSource?.questionId,
      ]),
      environmentId: card.environmentId,
      threadId: card.threadId,
      sourceId,
      kind: card.kind,
      surface,
    },
  };
}

export function installCardReviewCapture(options: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly surface: CardReviewSource["surface"];
  readonly deckAtom: Atom.Atom<AttentionDeck>;
  readonly enabledEnvironments: Atom.Atom<readonly EnvironmentId[]>;
  readonly permittedSources?: Atom.Atom<ReadonlySet<EnvironmentId>>;
  readonly storage?: {
    readonly load: () => Promise<string | null | undefined>;
    readonly save: (snapshot: string) => Promise<void>;
  };
  readonly record: (observation: ReviewObservation) => Promise<boolean>;
}) {
  const { registry } = options;
  const pending = new Map<string, ReviewObservation>();
  let recordedVisible = new Set<string>();
  let active: ReadonlySet<EnvironmentId> = new Set();
  let stopDeck: (() => void) | undefined;
  let draining = false;
  let closed = false;
  let retry: Fiber.Fiber<void> | undefined;
  let retryDelay = 1000;
  let initialized = options.storage === undefined;
  let storageErrorReported = false;
  let lastSave: Promise<void> = Promise.resolve();

  function reportStorageFailure() {
    if (storageErrorReported) return;
    storageErrorReported = true;
    reportClientError({
      kind: "card-review-outbox",
      level: "error",
      state: true,
      // oxlint-disable-next-line t3code/no-untranslated-copy -- operational diagnostic
      message: "Could not read or write the local card review outbox.",
    });
  }

  function scheduleRetry() {
    retry = Effect.runFork(
      Effect.sleep(retryDelay).pipe(
        Effect.andThen(
          Effect.sync(() => {
            retry = undefined;
            void drain();
          }),
        ),
      ),
    );
    retryDelay = Math.min(retryDelay * 2, 60_000);
  }

  function persist() {
    if (!options.storage) return Promise.resolve();
    const snapshot = JSON.stringify([...pending.values()]);
    const save = lastSave.then(() => options.storage?.save(snapshot));
    lastSave = save.catch(reportStorageFailure);
    return save;
  }

  async function drain() {
    if (closed || draining || retry !== undefined) return;
    draining = true;
    try {
      if (!initialized) {
        const saved = await options.storage?.load();
        for (const entry of saved ? decodeOutbox(saved) : []) {
          const key = observationKey(entry);
          if (!pending.has(key)) pending.set(key, entry);
        }
        initialized = true;
      }
      while (!closed && pending.size > 0) {
        if (options.storage) await persist();
        const permitted = options.permittedSources
          ? registry.get(options.permittedSources)
          : undefined;
        const next = [...pending].find(
          ([, entry]) =>
            active.has(entry.environmentId) && (permitted?.has(entry.input.environmentId) ?? true),
        );
        if (!next) break;
        const [key, observation] = next;
        if (!(await options.record(observation))) {
          scheduleRetry();
          break;
        }
        pending.delete(key);
        recordedVisible.add(key);
        if (options.storage) await persist();
        retryDelay = 1000;
        storageErrorReported = false;
      }
    } catch {
      reportStorageFailure();
      if (!closed) scheduleRetry();
    } finally {
      draining = false;
    }
  }

  function capture(deck: AttentionDeck) {
    const [reviewEnvironmentId] = active;
    if (!reviewEnvironmentId) return;
    const previousSize = pending.size;
    const visible = new Set<string>();
    const permitted = options.permittedSources ? registry.get(options.permittedSources) : undefined;
    for (const card of deck.items) {
      if (permitted && !permitted.has(card.environmentId)) continue;
      const observation = cardObservation(card, reviewEnvironmentId, options.surface);
      const key = observationKey(observation);
      visible.add(key);
      if (!recordedVisible.has(key) && !pending.has(key)) pending.set(key, observation);
    }
    recordedVisible = new Set([...recordedVisible].filter((key) => visible.has(key)));
    if (initialized && pending.size !== previousSize) void persist().catch(reportStorageFailure);
    void drain();
  }

  const stopEnabled = registry.subscribe(
    options.enabledEnvironments,
    (environments) => {
      active = new Set(environments);
      if (active.size === 0) {
        stopDeck?.();
        stopDeck = undefined;
      } else if (stopDeck === undefined) {
        stopDeck = registry.subscribe(options.deckAtom, capture, { immediate: true });
      } else {
        capture(registry.get(options.deckAtom));
      }
    },
    { immediate: true },
  );
  const stopSources = options.permittedSources
    ? registry.subscribe(options.permittedSources, () => {
        if (active.size > 0) capture(registry.get(options.deckAtom));
      })
    : undefined;
  return () => {
    closed = true;
    if (retry) Effect.runFork(Fiber.interrupt(retry));
    stopDeck?.();
    stopEnabled();
    stopSources?.();
  };
}
