import { useAtomSet, useAtomValue } from "@effect/atom-react";
import {
  connectLinkedThread,
  linkedConnectState,
  type LinkedEnvironmentConnectState,
  type LinkedThreadTarget,
  waitForPresent,
} from "@t3tools/client-runtime/linked-thread";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Subagent } from "@t3tools/contracts/orchestrationV2";
import * as Atom from "effect/reactivity/Atom";
import { useState } from "react";

import * as Option from "effect/Option";
import { connectPairingUrl, reachesEnvironment } from "../connection/onboarding";
import { linkedEnvironmentPrefillAtom } from "../features/connection/linkedEnvironmentPrefill";
import { buildPairingUrl } from "../features/connection/pairing";
import { environmentPresentations } from "./presentation";
import { peerLinkEnvironment, useLinkedEnvironments } from "./peerLinks";
import { useEnvironmentQuery } from "./query";
import { environmentSession } from "./session";
import { appAtomRegistry } from "./atom-registry";
import { useAtomCommand } from "./use-atom-command";

const NO_PRESENTATIONS_ATOM: typeof environmentPresentations.presentationsAtom = Atom.make(
  new Map(),
).pipe(Atom.withLabel("mobile-linked-thread-reach:empty-presentations"));

/**
 * What places a delegated task's thread: this app's own connections, and the links `environmentId`
 * holds. Links are listed only while a task runs somewhere this app is not connected to.
 */
export function useLinkedThreadReach(
  environmentId: EnvironmentId,
  subagents: ReadonlyArray<Pick<OrchestrationV2Subagent, "childThreadId" | "remoteChild">>,
) {
  // Only subscribe to environment presentations when a remote child exists so host churn elsewhere
  // does not re-render local subagent rows or sheets.
  const hasRemote = subagents.some(
    (subagent) => subagent.childThreadId === null && subagent.remoteChild !== undefined,
  );
  const presentationById = useAtomValue(
    hasRemote ? environmentPresentations.presentationsAtom : NO_PRESENTATIONS_ATOM,
  );
  const ownConnection = (id: EnvironmentId) => {
    const own = presentationById.get(id);
    return own && { connected: own.connection.phase === "connected" };
  };
  const remote = hasRemote
    ? subagents.flatMap((subagent) =>
        subagent.childThreadId === null &&
        subagent.remoteChild !== undefined &&
        ownConnection(subagent.remoteChild.environmentId)?.connected !== true
          ? [subagent.remoteChild.environmentId]
          : [],
      )
    : [];
  const links = useLinkedEnvironments(remote.length > 0 ? environmentId : null, remote);
  return { ownConnection, isLinked: (id: EnvironmentId) => links.has(id) };
}

/**
 * Connects this app to the environment `target` lives in. One step when the linking environment
 * can get a pairing for this app; with the forward's pairing code from the linked machine when it
 * asked for one; otherwise the caller opens the add-environment screen, which reads what was
 * learned about the machine.
 */
export function useConnectLinkedEnvironment(target: LinkedThreadTarget) {
  const setPrefill = useAtomSet(linkedEnvironmentPrefillAtom);
  const mayPair = useAtomValue(
    peerLinkEnvironment.pairClient.permissionAtom(target.viaEnvironmentId),
  );
  const quiet = { reportFailure: false, reportDefect: false } as const;
  const requestPairing = useAtomCommand(peerLinkEnvironment.pairClient, quiet);
  const requestForwardPairing = useAtomCommand(peerLinkEnvironment.pairForward, quiet);
  const reaches = useAtomCommand(reachesEnvironment, quiet);
  const pair = useAtomCommand(connectPairingUrl, quiet);
  const [state, setState] = useState<LinkedEnvironmentConnectState>({ phase: "idle" });
  const connect = async (forwardPairingCode?: string) => {
    setState({ phase: "connecting" });
    const prepared = environmentSession.preparedConnectionValueAtom(target.viaEnvironmentId);
    const outcome = await connectLinkedThread({
      target,
      ...(forwardPairingCode === undefined ? {} : { forwardPairingCode }),
      mayPair,
      // A reconnect right after a server restart has no address for a moment.
      viaHttpBaseUrl: () =>
        waitForPresent(
          () => Option.getOrNull(appAtomRegistry.get(prepared))?.httpBaseUrl || null,
          (notify) => appAtomRegistry.subscribe(prepared, notify),
        ),
      pairClient: requestPairing,
      pairForward: requestForwardPairing,
      reaches: async (host) => {
        const result = await reaches({ host, environmentId: target.environmentId });
        return result._tag === "Success" && result.value;
      },
      pair: async ({ host, pairingCode }) => {
        const result = await pair({
          pairingUrl: buildPairingUrl(host, pairingCode),
          expectedEnvironmentId: target.environmentId,
        });
        return result._tag === "Success";
      },
    });
    const next = linkedConnectState(outcome);
    setState(next);
    if (next.phase === "manual") {
      setPrefill({ environmentId: target.environmentId, label: next.label, host: next.host });
    }
    return outcome;
  };
  return { state, connect, mayPair };
}

/**
 * The thread of `target`, streamed through the environment that links to it. The stream runs only
 * while `active`; what it last showed stays, so coming back to the screen shows it at once.
 */
export function useLinkedThreadView(target: LinkedThreadTarget, active: boolean) {
  const viewTarget = {
    environmentId: target.viaEnvironmentId,
    input: { environmentId: target.environmentId, threadId: target.threadId },
  };
  const live = useEnvironmentQuery(active ? peerLinkEnvironment.threadView(viewTarget) : null);
  const view = useAtomValue(peerLinkEnvironment.lastThreadView(viewTarget));
  return {
    view,
    /** Why the stream is not running: it ended, or it waits to ask again. */
    error: live.failure ?? view?.error ?? null,
    /** Asks again now. */
    retry: live.refresh,
  };
}
