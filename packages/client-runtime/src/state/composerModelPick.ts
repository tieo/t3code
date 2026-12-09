import type { EnvironmentId, ModelSelection, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import {
  type ComposerModelPickBasis,
  type ComposerModelPickReconciliation,
  draftModelPickMatchesThread,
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

interface OwnSelection {
  readonly selection: ModelSelection;
  /** The live thread was busy since: a run that ends without reaching the model drops it. */
  readonly busySeen: boolean;
}

/** Models this client sent to each thread, by scoped thread key, until the thread reaches them. */
const ownThreadModelSelectionsAtom = Atom.make<ReadonlyMap<string, ReadonlyArray<OwnSelection>>>(
  new Map(),
).pipe(Atom.keepAlive);

/**
 * Notes a model the server accepted from this client for a thread (with a turn or as its
 * selection), so the thread reaching it later, a queued turn included, reads as this client's
 * change, not another's.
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
  next.set(
    key,
    [...(current.get(key) ?? []), { selection, busySeen: false }].slice(
      -MAX_OWN_SELECTIONS_PER_THREAD,
    ),
  );
  for (const oldest of next.keys()) {
    if (next.size <= MAX_OWN_SELECTION_THREADS) break;
    next.delete(oldest);
  }
  registry.set(ownThreadModelSelectionsAtom, next);
}

type OwnSelectionUpdate = {
  readonly key: string;
  readonly own: ReadonlyArray<OwnSelection>;
};

function updateOwnThreadModelSelections(
  registry: AtomRegistry.AtomRegistry,
  updates: ReadonlyArray<OwnSelectionUpdate>,
): void {
  const next = new Map(registry.get(ownThreadModelSelectionsAtom));
  for (const { key, own } of updates) {
    if (own.length > 0) next.set(key, own);
    else next.delete(key);
  }
  registry.set(ownThreadModelSelectionsAtom, next);
}

/**
 * The thread's sent models once the live thread is seen: one it shows is reached and dropped; a
 * busy thread marks the rest, and an idle one drops those whose run ended without reaching them.
 */
function settleOwnSelections(
  own: ReadonlyArray<OwnSelection>,
  thread: {
    readonly modelSelection: ModelSelection;
    readonly status: string;
    readonly heldQueue?: unknown;
  },
): ReadonlyArray<OwnSelection> {
  const busy = thread.status !== "idle" || (thread.heldQueue ?? null) !== null;
  return own.flatMap((entry) =>
    draftModelPickMatchesThread(entry.selection, thread.modelSelection) || (!busy && entry.busySeen)
      ? []
      : busy && !entry.busySeen
        ? [{ ...entry, busySeen: true }]
        : [entry],
  );
}

/**
 * Records the shown thread model under a new pick at once, cached or not, so the pick keeps what
 * the user saw. Releases a pick the thread already runs or that something else replaced since,
 * deciding that only on the live snapshot with no pick of this client in flight, so a cached or
 * optimistic model never releases or re-anchors a pick.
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
      if (
        (!entry.basis || !draftModelPickMatchesThread(entry.basis.pick, entry.pick)) &&
        !draftModelPickMatchesThread(entry.pick, thread.modelSelection)
      ) {
        changes.push({
          entry,
          change: { _tag: "record", basis: { pick: entry.pick, thread: thread.modelSelection } },
        });
        continue;
      }
      const own = (ownByThread.get(entry.key) ?? []).map(({ selection }) => selection);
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
    const ownUpdates: Array<OwnSelectionUpdate> = [];
    for (const [key, own] of ownByThread) {
      const ref = parseScopedThreadKey(key);
      if (!ref || unsettledKeys.has(key)) continue;
      const authoritativeThread = liveThread(ref);
      if (!authoritativeThread) continue;
      const settled = settleOwnSelections(own, authoritativeThread);
      if (settled.length !== own.length || settled.some((entry, index) => entry !== own[index])) {
        ownUpdates.push({ key, own: settled });
      }
    }
    return { changes, ownUpdates };
  });
  return input.registry.subscribe(
    changesAtom,
    ({ changes, ownUpdates }) => {
      if (changes.length > 0) input.apply(changes);
      // Updated only once the drafts hold their new bases, which no longer need them.
      if (ownUpdates.length > 0) updateOwnThreadModelSelections(input.registry, ownUpdates);
    },
    { immediate: true },
  );
}
