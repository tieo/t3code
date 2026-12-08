import type { EnvironmentId, ModelSelection, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import {
  type ComposerModelPickBasis,
  type ComposerModelPickReconciliation,
  reconcileComposerModelPick,
} from "@t3tools/shared/model";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";
import * as Option from "effect/Option";

import { scopedThreadKey } from "../environment/scoped.ts";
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
    const changes: Array<ComposerModelPickChange<Draft>> = [];
    for (const entry of get(input.entriesAtom)) {
      if (!threadKeys.has(entry.key)) continue;
      const thread = get(input.threadShellAtom(entry.ref));
      if (!thread) continue;
      const shown = reconcileComposerModelPick(entry.pick, entry.basis, thread.modelSelection);
      // The pick can match an old model while an earlier pick in flight still replaces it.
      if (get(input.pendingThreadIdsAtom(entry.ref.environmentId)).has(entry.ref.threadId)) {
        continue;
      }
      // Status and selection must come from the same emission; derived atoms can update apart.
      const shell = AsyncResult.getOrElse(
        get(input.shellStateAtom(entry.ref.environmentId)),
        () => null,
      );
      if (shell?.status !== "live") continue;
      const authoritativeThread = Option.getOrNull(shell.snapshot)?.threads.find(
        (candidate) => candidate.id === entry.ref.threadId,
      );
      if (!authoritativeThread) continue;
      const change = reconcileComposerModelPick(
        entry.pick,
        entry.basis,
        authoritativeThread.modelSelection,
      );
      if (change._tag !== "keep" && change._tag === shown._tag) changes.push({ entry, change });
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
