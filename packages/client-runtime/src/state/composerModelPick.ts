import {
  type ComposerModelPickBasis,
  type ComposerModelPickReconciliation,
  draftModelPickMatchesThread,
  reconcileComposerModelPick,
} from "@t3tools/shared/model";
import * as Option from "effect/Option";

import { scopedThreadKey } from "../environment/scoped.ts";
import type { EnvironmentShellState, EnvironmentThreadShell } from "./shell.ts";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

/**
 * Whether a composer pick saves on the thread now. A pick on the thread's own provider instance
 * does; one on another instance replaces the live session and waits for a sent message, except on
 * a thread paused on its usage limit: it has no live turn to disturb, and the switch is what the
 * server continues it on.
 */
export function threadPickAppliesNow(
  thread: Pick<EnvironmentThreadShell, "modelSelection" | "runtime" | "hasPendingRuntimeRequest">,
  pick: Pick<ModelSelection, "instanceId">,
): boolean {
  return (
    thread.modelSelection.instanceId === pick.instanceId ||
    (thread.runtime?.status === "failed" &&
      thread.runtime.lastErrorClass === "usage_limit" &&
      thread.runtime.usageLimitResetAt != null &&
      thread.hasPendingRuntimeRequest === false)
  );
}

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

/** The model the thread runs next: one set while a turn runs waits as its pending selection. */
export function threadModelSelection(thread: {
  readonly modelSelection: ModelSelection;
  readonly pendingModelSelection?: ModelSelection | null | undefined;
}): ModelSelection {
  return thread.pendingModelSelection ?? thread.modelSelection;
}

/**
 * The thread model a sent pick was made over. The server applies the pick only while the thread
 * is still on it, so a seat move, another client or an agent changing the model since wins. A
 * pick with no recorded basis is unknown, so it holds only where the thread already runs it.
 */
export function sentModelPickBasis(
  pick: ModelSelection,
  basis: ComposerModelPickBasis | null | undefined,
): ModelSelection {
  return basis && draftModelPickMatchesThread(basis.pick, pick) ? basis.thread : pick;
}

/**
 * Records the shown thread model under a new pick at once, cached or not. Releases a pick the
 * thread runs or that something else replaced since, only on the live snapshot with no command in
 * flight; the server checks sent picks itself, so this only keeps the composer truthful.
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
    for (const entry of get(input.entriesAtom)) {
      if (!threadKeys.has(entry.key)) continue;
      const thread = get(input.threadShellAtom(entry.ref));
      if (!thread) continue;
      const shown = threadModelSelection(thread);
      if (
        (!entry.basis || !draftModelPickMatchesThread(entry.basis.pick, entry.pick)) &&
        !draftModelPickMatchesThread(entry.pick, shown)
      ) {
        changes.push({
          entry,
          change: { _tag: "record", basis: { pick: entry.pick, thread: shown } },
        });
        continue;
      }
      if (reconcileComposerModelPick(entry.pick, entry.basis, shown)._tag === "keep") continue;
      // The pick can match an old model while an earlier pick in flight still replaces it.
      const authoritativeThread = liveThread(entry.ref);
      if (!authoritativeThread) continue;
      const change = reconcileComposerModelPick(
        entry.pick,
        entry.basis,
        threadModelSelection(authoritativeThread),
      );
      if (change._tag !== "keep") changes.push({ entry, change });
    }
    return changes;
  });
  return input.registry.subscribe(
    changesAtom,
    (changes) => {
      if (changes.length > 0) input.apply(changes);
    },
    { immediate: true },
  );
}
