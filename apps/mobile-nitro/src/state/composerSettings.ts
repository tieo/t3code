import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  type ComposerModelPickEntry,
  subscribeComposerModelPickReconciliation,
} from "@t3tools/client-runtime/state/composer-model-pick";
import type { ComposerModelPickBasis } from "@t3tools/shared/model";

import { appAtomRegistry } from "./registry.ts";
import * as Atom from "effect/reactivity/Atom";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";

type ThreadRef = { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };

/** The composer's pending picks for a thread, as apps/mobile keeps them in its draft settings. */
export type ComposerSettings = {
  readonly modelSelection?: ModelSelection;
  /** The thread's model when `modelSelection` was picked; the pick lapses once that changes. */
  readonly modelPickBasis?: ComposerModelPickBasis;
  readonly runtimeMode?: RuntimeMode;
};

const composerSettingsFamily = Atom.family((_key: string) =>
  Atom.make<ComposerSettings>({}).pipe(Atom.keepAlive),
);

export const composerSettingsAtom = (ref: ThreadRef) =>
  composerSettingsFamily(`${ref.environmentId}:${ref.threadId}`);

/** Threads whose composer holds a model pick, so the reconciliation can find their settings. */
const pickRefsAtom = Atom.make<ReadonlyMap<string, ThreadRef>>(new Map()).pipe(Atom.keepAlive);

export function updateComposerSettings(
  ref: ThreadRef,
  patch: (current: ComposerSettings) => ComposerSettings,
) {
  const atom = composerSettingsAtom(ref);
  const next = patch(appAtomRegistry.get(atom));
  appAtomRegistry.set(atom, next);
  const key = scopedThreadKey(ref);
  const refs = appAtomRegistry.get(pickRefsAtom);
  if (refs.has(key) !== (next.modelSelection !== undefined)) {
    const nextRefs = new Map(refs);
    if (next.modelSelection === undefined) nextRefs.delete(key);
    else nextRefs.set(key, { environmentId: ref.environmentId, threadId: ref.threadId });
    appAtomRegistry.set(pickRefsAtom, nextRefs);
  }
}

function withoutModelPick({
  modelSelection: _pick,
  modelPickBasis: _basis,
  ...rest
}: ComposerSettings): ComposerSettings {
  return rest;
}

/** Drops the composer's pick once the server took this exact one; a newer pick stays. */
export function releaseComposerModelPick(ref: ThreadRef, pick: ModelSelection) {
  updateComposerSettings(ref, (current) =>
    current.modelSelection === pick ? withoutModelPick(current) : current,
  );
}

/**
 * Releases composer picks the thread runs or that something else (a seat move, another client,
 * an agent) replaced since, and records the thread's model under new picks, as web and
 * apps/mobile do.
 */
export function subscribeComposerSettingsModelPicks(
  input: Omit<
    Parameters<typeof subscribeComposerModelPickReconciliation<ComposerSettings>>[0],
    "registry" | "entriesAtom" | "apply"
  >,
) {
  const entriesAtom = Atom.make((get) => {
    const entries: Array<ComposerModelPickEntry<ComposerSettings>> = [];
    for (const [key, ref] of get(pickRefsAtom)) {
      const settings = get(composerSettingsAtom(ref));
      if (!settings.modelSelection) continue;
      entries.push({
        key,
        ref,
        draft: settings,
        pick: settings.modelSelection,
        basis: settings.modelPickBasis,
      });
    }
    return entries;
  });
  return subscribeComposerModelPickReconciliation({
    ...input,
    registry: appAtomRegistry,
    entriesAtom,
    apply: (changes) => {
      for (const { entry, change } of changes) {
        updateComposerSettings(entry.ref, (current) =>
          current !== entry.draft
            ? current
            : change._tag === "record"
              ? { ...current, modelPickBasis: change.basis }
              : withoutModelPick(current),
        );
      }
    },
  });
}
