import type { EnvironmentId, ModelSelection, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import {
  type ComposerModelPickBasis,
  type ComposerModelPickReconciliation,
  reconcileComposerModelPick,
} from "@t3tools/shared/model";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";
import * as Option from "effect/Option";

import { parseScopedThreadKey, scopedThreadKey } from "../environment/scoped.ts";
import type { EnvironmentShellState, EnvironmentThreadShell } from "./shell.ts";

/** A composer draft that holds a model pick for an existing thread. */
export interface ComposerModelPickEntry<Draft> {
  readonly key: string;
  readonly ref: ScopedThreadRef;
  readonly draft: Draft;
  readonly pick: ModelSelection;
  readonly basis: ComposerModelPickBasis | undefined;
}

export interface ComposerModelPickChange<Draft> {
  readonly entry: ComposerModelPickEntry<Draft>;
  readonly change: Exclude<ComposerModelPickReconciliation, { readonly _tag: "keep" }>;
}

const MAX_OWN_SELECTIONS_PER_THREAD = 4;
const MAX_OWN_SELECTION_THREADS = 32;

/** Models this client sent to each thread, by scoped thread key, until the thread reaches them. */
const ownThreadModelSelectionsAtom = Atom.make<ReadonlyMap<string, ReadonlyArray<ModelSelection>>>(
  new Map(),
).pipe(Atom.keepAlive);

/**
 * Notes a model this client sends to a thread (with a turn or as its selection), so the thread
 * reaching it later, a queued turn included, reads as this client's change, not another's.
 */
export function rememberOwnThreadModelSelection(
  registry: AtomRegistry.AtomRegistry,
  ref: ScopedThreadRef,
  selection: ModelSelection,
): void {
  const key = scopedThreadKey(ref);
  const current = registry.get(ownThreadModelSelectionsAtom);
  const next = new Map(current);
  // Re-inserted so the thread sent to longest ago is the first one dropped.
  next.delete(key);
  next.set(key, [...(current.get(key) ?? []), selection].slice(-MAX_OWN_SELECTIONS_PER_THREAD));
  for (const oldest of next.keys()) {
    if (next.size <= MAX_OWN_SELECTION_THREADS) break;
    next.delete(oldest);
  }
  registry.set(ownThreadModelSelectionsAtom, next);
}

function forgetOwnThreadModelSelections(
  registry: AtomRegistry.AtomRegistry,
  reached: ReadonlyArray<{ readonly key: string; readonly thread: ModelSelection }>,
): void {
  const next = new Map(registry.get(ownThreadModelSelectionsAtom));
  for (const { key, thread } of reached) {
    const kept = (next.get(key) ?? []).filter(
      (selection) => reconcileComposerModelPick(selection, undefined, thread)._tag !== "release",
    );
    if (kept.length > 0) next.set(key, kept);
    else next.delete(key);
  }
  registry.set(ownThreadModelSelectionsAtom, next);
}

/**
 * Releases composer picks the thread already runs or that something else replaced since, and
 * records the thread's model for new picks. Decides only on the live snapshot with no pick of
 * this client in flight, so a cached or optimistic model never releases or anchors a pick.
 */
export function subscribeComposerModelPickReconciliation<Draft>(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly entriesAtom: Atom.Atom<ReadonlyArray<ComposerModelPickEntry<Draft>>>;
  readonly threadRefsAtom: Atom.Atom<ReadonlyArray<ScopedThreadRef>>;
  readonly threadShellAtom: (ref: ScopedThreadRef) => Atom.Atom<EnvironmentThreadShell | null>;
  readonly shellStateAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<EnvironmentShellState, unknown>>;
  readonly pendingThreadIdsAtom: (environmentId: EnvironmentId) => Atom.Atom<ReadonlySet<ThreadId>>;
  readonly apply: (changes: ReadonlyArray<ComposerModelPickChange<Draft>>) => void;
}): () => void {
  const threadKeysAtom = Atom.map(
    input.threadRefsAtom,
    (refs) => new Set(refs.map(scopedThreadKey)),
  );
  const changesAtom = Atom.make((get) => {
    const threadKeys = get(threadKeysAtom);
    const ownByThread = get(ownThreadModelSelectionsAtom);
    const changes: Array<ComposerModelPickChange<Draft>> = [];
    // Status and selection must come from the same emission; derived atoms can update apart.
    const liveThread = (ref: ScopedThreadRef) => {
      if (get(input.pendingThreadIdsAtom(ref.environmentId)).has(ref.threadId)) return null;
      const shell = AsyncResult.getOrElse(get(input.shellStateAtom(ref.environmentId)), () => null);
      if (shell?.status !== "live") return null;
      return (
        Option.getOrNull(shell.snapshot)?.threads.find(
          (candidate) => candidate.id === ref.threadId,
        ) ?? null
      );
    };
    // A pick this round could not settle still needs its thread's sent models next round.
    const unsettledKeys = new Set<string>();
    for (const entry of get(input.entriesAtom)) {
      if (!threadKeys.has(entry.key)) continue;
      const thread = get(input.threadShellAtom(entry.ref));
      if (!thread) continue;
      const own = ownByThread.get(entry.key) ?? [];
      const shown = reconcileComposerModelPick(entry.pick, entry.basis, thread.modelSelection, own);
      if (shown._tag === "keep") {
        unsettledKeys.add(entry.key);
        continue;
      }
      // The pick can match an old model while an earlier pick in flight still replaces it.
      const authoritativeThread = liveThread(entry.ref);
      const change = authoritativeThread
        ? reconcileComposerModelPick(
            entry.pick,
            entry.basis,
            authoritativeThread.modelSelection,
            own,
          )
        : null;
      if (!change || change._tag === "keep" || change._tag !== shown._tag) {
        unsettledKeys.add(entry.key);
        continue;
      }
      changes.push({ entry, change });
    }
    // A sent model is no longer needed once the live thread shows it, pick or not.
    const reached: Array<{ readonly key: string; readonly thread: ModelSelection }> = [];
    for (const [key, own] of ownByThread) {
      const ref = parseScopedThreadKey(key);
      if (!ref || unsettledKeys.has(key)) continue;
      const authoritativeThread = liveThread(ref);
      if (
        authoritativeThread &&
        own.some(
          (selection) =>
            reconcileComposerModelPick(selection, undefined, authoritativeThread.modelSelection)
              ._tag === "release",
        )
      ) {
        reached.push({ key, thread: authoritativeThread.modelSelection });
      }
    }
    return { changes, reached };
  });
  return input.registry.subscribe(
    changesAtom,
    ({ changes, reached }) => {
      if (changes.length > 0) input.apply(changes);
      // Forgotten only once the drafts hold the new basis, which no longer needs it.
      if (reached.length > 0) forgetOwnThreadModelSelections(input.registry, reached);
    },
    { immediate: true },
  );
}
