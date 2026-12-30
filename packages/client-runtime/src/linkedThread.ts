import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2ThreadHistoryPage,
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadStreamItem,
} from "@t3tools/contracts/orchestrationV2";
import type {
  PeerLinkClientPairingResult,
  PeerLinkForwardPairingResult,
} from "@t3tools/contracts/peerLink";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ServerProviderModel } from "@t3tools/contracts/server";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import { createModelSelection, getProviderOptionCurrentValue } from "@t3tools/shared/model";
import { isReasoningSelect, selectableProviderOptionChoices } from "./modelTraits.ts";
import { environmentBasePath } from "@t3tools/shared/advertisedEndpoint";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { subscriptionRetryDelay } from "./rpc/client.ts";
import { reportClientError } from "./errorReporting.ts";
import {
  deriveRunlessWorkStartedAt,
  deriveThreadStructureRuntime,
} from "./state/threadExecution.ts";
import {
  EMPTY_EARLIER_HISTORY_CONTINUATION_BUDGET,
  nextEarlierHistoryContinuationBudget,
  type EarlierHistoryContinuationBudget,
} from "./state/threadHistoryMerge.ts";
import {
  applyThreadHistoryPage,
  applyThreadStreamItem,
  initialThreadStreamState,
  MAX_TEXT_DELTA_RESYNCS,
  prependThreadHistory,
  THREAD_SUBSCRIPTION_RETRY_DELAY,
  type ThreadStreamState,
} from "./state/threadStream.ts";

/** A thread on a linked environment, read through the environment that holds the link. */
export interface LinkedThreadTarget {
  /** The environment this client is connected to, which reads the thread over its link. */
  readonly viaEnvironmentId: EnvironmentId;
  /** The linked environment the thread lives in. */
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  /** What to call the linked environment and the thread until the first page names them. */
  readonly label: string;
  readonly title: string | null;
}

export type LinkedThreadOpen = "direct" | "linked" | "unavailable";

/**
 * How a client opens a thread on `environmentId` that a thread or link in `viaEnvironmentId`
 * points at. A connection of the client's own always wins, since it can do more than read. Without
 * one, the environment holding the link reads it. A saved environment that neither answers nor is
 * linked still opens directly, where the client says it is offline.
 */
export function resolveLinkedThreadOpen(input: {
  readonly environmentId: EnvironmentId;
  readonly viaEnvironmentId: EnvironmentId;
  /** The client's own saved connection to `environmentId`, when it has one. */
  readonly own: { readonly connected: boolean } | undefined;
  /** Whether `viaEnvironmentId` holds a link to `environmentId`. */
  readonly linked: boolean;
}): LinkedThreadOpen {
  if (input.environmentId === input.viaEnvironmentId) return "direct";
  if (input.own?.connected === true) return "direct";
  if (input.linked) return "linked";
  return input.own === undefined ? "unavailable" : "direct";
}

/**
 * Why no forward was used, as a closed code a report can carry: the address of the linking
 * environment is missing or already a forward, the client had no way to ask, the ask failed, or the
 * linking environment answered `forward_unsupported:<its reason>`.
 */
export type LinkedForwardSkip =
  | "no_via_url"
  | "via_is_forward"
  | "forward_not_requested"
  | "forward_null"
  | `forward_unsupported:${Exclude<PeerLinkForwardPairingResult, { type: "credential" }>["reason"]}`;

export type LinkedEnvironmentConnection =
  /** This client paired with the linked environment and saved it. */
  | { readonly type: "connected" }
  /**
   * No address the linking environment knows answers from this device, and it forwards none.
   * `reason` is the step that skipped the forward; `probes` how many addresses were tried.
   */
  | {
      readonly type: "unreachable";
      readonly label: string;
      readonly reason: LinkedForwardSkip;
      readonly probes: number;
    }
  /**
   * The user pairs with a code of their own, in the add-environment flow, with this filled in.
   * `reason` is set when the linking environment gave no pairing at all.
   */
  | {
      readonly type: "manual";
      readonly label: string;
      readonly host: string | null;
      readonly reason?: "pairing_null" | "permission";
    }
  /**
   * The linking environment forwards it once given a pairing code minted on the linked machine;
   * `refused` when the code given was not taken.
   */
  | { readonly type: "forward_code"; readonly label: string; readonly refused: boolean };

export function linkedConnectState(outcome: LinkedEnvironmentConnection) {
  switch (outcome.type) {
    case "connected":
      return { phase: "idle" } as const;
    case "forward_code":
      return { phase: outcome.refused ? "code_refused" : "code", label: outcome.label } as const;
    case "manual":
      if (outcome.reason === "permission")
        return { phase: "blocked", label: outcome.label } as const;
      return outcome.host
        ? ({ phase: "manual", label: outcome.label, host: outcome.host } as const)
        : ({ phase: "failed", label: outcome.label } as const);
    case "unreachable":
      if (
        outcome.reason === "forward_unsupported:client_access" ||
        outcome.reason === "forward_unsupported:refused"
      ) {
        return { phase: "blocked", label: outcome.label } as const;
      }
      return {
        phase:
          outcome.reason === "forward_unsupported:unreachable" ||
          outcome.reason === "forward_not_requested"
            ? "unreachable"
            : "failed",
        label: outcome.label,
      } as const;
  }
}

export type LinkedEnvironmentConnectState =
  | ReturnType<typeof linkedConnectState>
  | { readonly phase: "connecting" };

/**
 * Where the linking environment forwards `path` for this client: on the origin the client reaches
 * it at. Null when the client reaches the linking environment through a forward itself, since
 * that one forwards only its own links.
 */
function linkedEnvironmentForwardUrl(viaHttpBaseUrl: string, path: string): string | null {
  const via = new URL(viaHttpBaseUrl);
  if (environmentBasePath(via.pathname) !== "/") return null;
  return new URL(path, via.origin).toString();
}

/**
 * Connects this client to a linked environment: at an address of its own when this device reaches
 * one, else, or when the user gave a code for the forward, at the path where the linking
 * environment forwards it. Anything short of that leaves the user to pair by hand.
 */
export async function connectLinkedEnvironment(options: {
  readonly label: string;
  /** Asks the linking environment for a pairing; null when it could not answer. */
  readonly requestPairing: () => Promise<PeerLinkClientPairingResult | null>;
  /**
   * Asks the linking environment for a pairing at its forward, giving it `pairingCode` from the
   * linked machine when set; null when it could not answer.
   */
  readonly requestForwardPairing?: (
    pairingCode?: string,
  ) => Promise<PeerLinkForwardPairingResult | null>;
  /** A pairing code from the linked machine for the forward, which the user typed. */
  readonly forwardPairingCode?: string;
  /** Where this client reaches the linking environment. */
  readonly viaHttpBaseUrl?: string | null;
  /** Whether an address answers this device as the linked environment. */
  readonly reaches: (host: string) => Promise<boolean>;
  /** Pairs at `host` with the one-time credential and saves the environment. */
  readonly pair: (input: {
    readonly host: string;
    readonly pairingCode: string;
  }) => Promise<boolean>;
}): Promise<LinkedEnvironmentConnection> {
  if (options.forwardPairingCode !== undefined) {
    const forwarded = await connectThroughForward(options);
    if ("outcome" in forwarded) return forwarded.outcome;
  }
  const pairing = await options.requestPairing();
  if (pairing === null) {
    return { type: "manual", label: options.label, host: null, reason: "pairing_null" };
  }
  const { label, urls } = pairing;
  // Asked together, taken in the linking environment's order of preference.
  const probes = urls.map((url) =>
    options.reaches(url).then(
      (reached) => (reached ? url : null),
      () => null,
    ),
  );
  let host: string | null = null;
  for (const probe of probes) {
    host = await probe;
    if (host !== null) break;
  }
  let skipped: LinkedForwardSkip = "forward_null";
  if (host === null) {
    const forwarded = await connectThroughForward(options);
    if ("outcome" in forwarded) return forwarded.outcome;
    skipped = forwarded.skipped;
  }
  if (pairing.type === "unsupported") {
    return { type: "manual", label, host: host ?? urls[0] ?? null };
  }
  if (host === null) return { type: "unreachable", label, reason: skipped, probes: urls.length };
  return (await options.pair({ host, pairingCode: pairing.credential }))
    ? { type: "connected" }
    : { type: "manual", label, host };
}

/**
 * Tells where a session sees it which step ended a connect press short of a connection. The
 * message is only the bounded reason code, with no label or environment id in it; a press that
 * connected or hands over to a code the user types reports nothing.
 */
export function reportLinkedConnectOutcome(
  outcome: LinkedEnvironmentConnection,
  viaEnvironmentId: EnvironmentId,
): void {
  if (outcome.type === "unreachable") {
    reportClientError(
      {
        kind: "linked-connect",
        level: "warning",
        state: true,
        // oxlint-disable-next-line t3code/no-untranslated-copy -- goes to the error intake, never shown
        message: `linked connect unreachable: ${outcome.reason}`,
        tags: { reason: outcome.reason, probes: String(outcome.probes) },
        fingerprint: ["unreachable", outcome.reason],
      },
      viaEnvironmentId,
    );
  } else if (outcome.type === "manual" && outcome.reason !== undefined) {
    reportClientError(
      {
        kind: "linked-connect",
        level: "warning",
        state: true,
        // oxlint-disable-next-line t3code/no-untranslated-copy -- goes to the error intake, never shown
        message: `linked connect manual: ${outcome.reason}`,
        tags: { reason: outcome.reason },
        fingerprint: ["manual", outcome.reason],
      },
      viaEnvironmentId,
    );
  }
}

/** How long a press waits for the linking environment's connection to be ready. */
export const LINKED_VIA_WAIT_MS = 3_000;

/**
 * `read()` once it is not null, else the first non-null value `subscribe` announces within
 * `waitMs`; null when none comes. A connection that reconnects right after a server restart has no
 * address for a moment, which a press made then must not mistake for one that never will.
 */
export function waitForPresent<T>(
  read: () => T | null,
  subscribe: (notify: () => void) => () => void,
  waitMs = LINKED_VIA_WAIT_MS,
): Promise<T | null> {
  const now = read();
  if (now !== null) return Promise.resolve(now);
  return new Promise((resolve) => {
    let stop = () => {};
    const finish = (value: T | null) => {
      clearTimeout(timer);
      stop();
      resolve(value);
    };
    // oxlint-disable-next-line effecttsgo/global-timers -- Called from event handlers, outside an Effect runtime.
    const timer = setTimeout(() => finish(read()), waitMs);
    stop = subscribe(() => {
      const value = read();
      if (value !== null) finish(value);
    });
  });
}

/** A command's settled result as far as connecting reads it. */
export type LinkedCommandResult<T> =
  | { readonly _tag: "Success"; readonly value: T }
  | { readonly _tag: "Failure" };

/**
 * Connects a client to the environment `target` lives in and reports a press that did not
 * end in a connection. Shared by the apps, which supply only how a command runs: the
 * forward's pairing code reaches the linking environment, and its address is waited for.
 */
export async function connectLinkedThread(input: {
  readonly target: Pick<LinkedThreadTarget, "viaEnvironmentId" | "environmentId" | "label">;
  /** A pairing code minted on the linked machine, for the forward. */
  readonly forwardPairingCode?: string;
  /** Whether this client may ask the linking environment for pairings. */
  readonly mayPair: boolean;
  /** Where this client reaches the linking environment, waited for while it is not ready. */
  readonly viaHttpBaseUrl: () => Promise<string | null>;
  readonly pairClient: (request: {
    readonly environmentId: EnvironmentId;
    readonly input: { readonly environmentId: EnvironmentId };
  }) => Promise<LinkedCommandResult<PeerLinkClientPairingResult>>;
  readonly pairForward: (request: {
    readonly environmentId: EnvironmentId;
    readonly input: { readonly environmentId: EnvironmentId; readonly pairingCode?: string };
  }) => Promise<LinkedCommandResult<PeerLinkForwardPairingResult>>;
  readonly reaches: (host: string) => Promise<boolean>;
  readonly pair: (request: {
    readonly host: string;
    readonly pairingCode: string;
  }) => Promise<boolean>;
}): Promise<LinkedEnvironmentConnection> {
  const { target } = input;
  if (!input.mayPair)
    return { type: "manual", label: target.label, host: null, reason: "permission" };
  const viaHttpBaseUrl = await input.viaHttpBaseUrl();
  const outcome = await connectLinkedEnvironment({
    label: target.label,
    ...(input.forwardPairingCode === undefined
      ? {}
      : { forwardPairingCode: input.forwardPairingCode }),
    requestPairing: async () => {
      const result = await input.pairClient({
        environmentId: target.viaEnvironmentId,
        input: { environmentId: target.environmentId },
      });
      return result._tag === "Success" ? result.value : null;
    },
    requestForwardPairing: async (pairingCode) => {
      const result = await input.pairForward({
        environmentId: target.viaEnvironmentId,
        input: {
          environmentId: target.environmentId,
          ...(pairingCode === undefined ? {} : { pairingCode }),
        },
      });
      return result._tag === "Success" ? result.value : null;
    },
    viaHttpBaseUrl,
    reaches: input.reaches,
    pair: input.pair,
  });
  reportLinkedConnectOutcome(outcome, target.viaEnvironmentId);
  return outcome;
}

/** Pairs at the linking environment's forward, or says which step skipped it. */
async function connectThroughForward(options: {
  readonly requestForwardPairing?: (
    pairingCode?: string,
  ) => Promise<PeerLinkForwardPairingResult | null>;
  readonly forwardPairingCode?: string;
  readonly viaHttpBaseUrl?: string | null;
  readonly pair: (input: {
    readonly host: string;
    readonly pairingCode: string;
  }) => Promise<boolean>;
}): Promise<
  { readonly outcome: LinkedEnvironmentConnection } | { readonly skipped: LinkedForwardSkip }
> {
  if (options.requestForwardPairing === undefined) return { skipped: "forward_not_requested" };
  if (!options.viaHttpBaseUrl) return { skipped: "no_via_url" };
  const forward = await options.requestForwardPairing(options.forwardPairingCode).catch(() => null);
  if (forward === null) return { skipped: "forward_null" };
  if (forward.type === "unsupported") {
    return forward.reason === "needs_code" || forward.reason === "code_refused"
      ? {
          outcome: {
            type: "forward_code",
            label: forward.label,
            refused: forward.reason === "code_refused",
          },
        }
      : { skipped: `forward_unsupported:${forward.reason}` };
  }
  const host = linkedEnvironmentForwardUrl(options.viaHttpBaseUrl, forward.path);
  if (host === null) return { skipped: "via_is_forward" };
  return {
    outcome: (await options.pair({ host, pairingCode: forward.credential }))
      ? { type: "connected" }
      : { type: "manual", label: forward.label, host: null },
  };
}

const hasStringField = <K extends string>(value: unknown, key: K): value is Record<K, string> =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as Record<string, unknown>)[key] === "string";

/** Whether a failed read can succeed later with nothing changed: the linked environment was only out of reach. */
const isLinkedThreadUnreachable = (error: unknown): boolean =>
  hasStringField(error, "_tag") &&
  error._tag === "PeerLinkThreadReadError" &&
  hasStringField(error, "reason") &&
  error.reason === "unreachable";

export interface LinkedThreadFailure {
  readonly missingLink?: true;
  readonly title: string;
  readonly detail: string;
  /** Whether reading again can succeed without the user changing something first. */
  readonly retryable: boolean;
}

/**
 * A failed read in the user's words. `via` and `label` name the two environments as the client
 * knows them; the server's own label wins once it has answered with one.
 */
export function linkedThreadFailure(
  error: unknown,
  names: { readonly via: string; readonly label: string },
  resolve: M = mSource,
): LinkedThreadFailure {
  const via = names.via;
  const serverMessage = hasStringField(error, "message") ? error.message : "";
  if (!hasStringField(error, "_tag") || error._tag !== "PeerLinkThreadReadError") {
    // An environment from before this read answers with an unknown method.
    return {
      title: resolve(msg`Could not read this thread through ${{ via }}`),
      detail:
        serverMessage ||
        resolve(msg`${{ via }} may need an update before it can read linked threads.`),
      retryable: true,
    };
  }
  const retryable = isLinkedThreadUnreachable(error);
  const label = hasStringField(error, "label") ? error.label : names.label;
  const reason = hasStringField(error, "reason") ? error.reason : "";
  switch (reason) {
    case "disabled":
      return {
        title: resolve(msg`Linked environments is off on ${{ via }}`),
        // Older versions turn links off in Labs; newer ones only by policy, which names itself.
        detail:
          serverMessage ||
          resolve(
            msg`Turn it on in ${{ via }}'s Settings → Labs to read threads on the machines it links to.`,
          ),
        retryable,
      };
    case "unknown_link":
      return {
        missingLink: true,
        title: resolve(msg`${{ via }} is no longer linked to ${{ label }}`),
        detail: resolve(
          msg`Link it again in ${{ via }}'s Settings → Connections to read its threads from here.`,
        ),
        retryable,
      };
    case "expired":
      return {
        title: resolve(msg`The link from ${{ via }} to ${{ label }} expired`),
        detail: resolve(
          msg`Link it again in ${{ via }}'s Settings → Connections with a new pairing code.`,
        ),
        retryable,
      };
    case "rejected":
      return {
        title: resolve(msg`${{ label }} refused the read`),
        detail: serverMessage,
        retryable,
      };
    case "thread_not_found":
      return {
        title: resolve(msg`This thread is no longer on ${{ label }}`),
        detail: resolve(msg("It may have been deleted there.")),
        retryable,
      };
    case "incompatible":
      return {
        title: resolve(msg`${{ label }} needs an update`),
        detail: serverMessage,
        retryable,
      };
    default:
      return {
        title: resolve(msg`${{ label }} is not answering ${{ via }}`),
        detail: serverMessage,
        retryable,
      };
  }
}

const WORKING_STATUSES = new Set(["preparing", "queued", "starting", "running", "waiting"]);

/** Whether the thread has work under way, for the note that stands where its composer would. */
export function isLinkedThreadWorking(projection: OrchestrationV2ThreadProjection): boolean {
  return (
    WORKING_STATUSES.has(deriveThreadStructureRuntime(projection)?.status ?? "") ||
    deriveRunlessWorkStartedAt(projection) !== null
  );
}

/** How long a view waits before asking again for a thread whose environment did not answer. */
export const LINKED_THREAD_RETRY_MS = 15_000;

type HistoryAnchor = Pick<OrchestrationV2ProjectedTurnItem, "sourceThreadId" | "sourceItemId">;

interface LinkedHistoryWindow {
  readonly sequence: number;
  readonly cursor: string;
}

interface LinkedHistoryRequest {
  readonly window: LinkedHistoryWindow;
  readonly cursor: string;
  readonly kind: "earlier" | "restore";
  readonly budget: EarlierHistoryContinuationBudget;
}

function includesHistoryAnchor(rows: ReadonlyArray<HistoryAnchor>, anchor: HistoryAnchor): boolean {
  return rows.some(
    (row) =>
      row.sourceThreadId === anchor.sourceThreadId && row.sourceItemId === anchor.sourceItemId,
  );
}

/** A linked thread as its view holds it: the thread's own stream, reduced as any thread's is. */
export interface LinkedThreadView {
  readonly thread: ThreadStreamState;
  /** Original window, before the view added any history pages. */
  readonly snapshot: Extract<OrchestrationV2ThreadStreamItem, { readonly kind: "snapshot" }> | null;
  /** Why the stream stopped, while the view waits to ask again; the next item clears it. */
  readonly error: unknown;
  readonly history: { readonly loading: boolean; readonly failed: boolean };
  /** Pagination progress survives the temporary view that hides the cursor during reconnect. */
  readonly loadedHistory: {
    readonly window: LinkedHistoryWindow;
    readonly nextCursor: string | null;
    /** The oldest row still to recover, even if a read fails or the view closes during backfill. */
    readonly restoreThrough: HistoryAnchor | null;
  } | null;
  /** Loads the turns before the ones shown. Does nothing while a page loads or none is left. */
  readonly loadEarlier: () => void;
}

/**
 * What a view keeps once its stream shows `next`. A stream that was opened again has read nothing
 * until its snapshot arrives, so the thread read before stays, with the new stream's state beside
 * it. Its earlier turns load again only once that stream has a thread of its own to add them to.
 */
export const keepLinkedThreadView = (
  kept: LinkedThreadView | null,
  next: LinkedThreadView,
): LinkedThreadView =>
  next.thread.projection !== null || kept === null || kept.thread.projection === null
    ? next
    : {
        ...next,
        thread: { ...kept.thread, historyCursor: null },
        snapshot: kept.snapshot,
        loadedHistory: kept.loadedHistory,
      };

/**
 * Follows a linked environment's thread for as long as something consumes the result. The thread
 * is built from the same stream items and with the same reducer as a guest page's, and older
 * turns load through the same cursor. A linked environment that stops answering is asked again
 * after a wait, with what was read kept; any other failure ends the stream.
 */
export const followLinkedThread = <E, R, E2, R2>(source: {
  readonly items: (options: {
    readonly acceptTextDeltas: boolean;
    readonly ifSnapshotMatches: string | null;
  }) => Stream.Stream<OrchestrationV2ThreadStreamItem, E, R>;
  readonly historyPage: (cursor: string) => Effect.Effect<OrchestrationV2ThreadHistoryPage, E2, R2>;
  readonly previous?: LinkedThreadView | null;
}): Stream.Stream<LinkedThreadView, E, R | R2> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const requests = yield* Queue.unbounded<LinkedHistoryRequest | null>();
      let requested = false;
      let previous = source.previous ?? null;
      let snapshotWindow: LinkedHistoryWindow | null = null;
      let deltaResyncs = 0;
      let activeAttempt: Deferred.Deferred<Duration.Input | null> | null = null;
      const requestPage = (
        window: LinkedHistoryWindow,
        cursor: string,
        kind: LinkedHistoryRequest["kind"],
        budget: EarlierHistoryContinuationBudget = EMPTY_EARLIER_HISTORY_CONTINUATION_BUDGET,
      ) => {
        requested = true;
        Queue.offerUnsafe(requests, { window, cursor, kind, budget });
      };
      let view: LinkedThreadView = {
        thread: initialThreadStreamState,
        snapshot: null,
        error: null,
        history: { loading: false, failed: false },
        loadedHistory: null,
        loadEarlier: () => {
          const cursor = view.thread.historyCursor;
          if (requested || snapshotWindow === null || cursor === null) return;
          requestPage(snapshotWindow, cursor, "earlier");
        },
      };
      const show = (patch: Partial<LinkedThreadView>) => {
        view = { ...view, ...patch };
        return view;
      };

      const onItem = (item: OrchestrationV2ThreadStreamItem): LinkedThreadView | null => {
        let thread = applyThreadStreamItem(view.thread, item);
        if (
          item.kind === "text-delta" &&
          item.sequence > view.thread.sequence &&
          thread === view.thread
        ) {
          return null;
        }
        if (item.kind !== "snapshot") return show({ thread, snapshot: null, error: null });

        const kept = view.thread.projection === null ? previous : view;
        previous = null;
        const loaded = kept?.loadedHistory;
        const window =
          thread.historyCursor === null
            ? null
            : { sequence: thread.sequence, cursor: thread.historyCursor };
        let loadedHistory: LinkedThreadView["loadedHistory"] = null;
        if (window && kept?.thread.projection && loaded) {
          // A live update can advance the revision and move the window without invalidating held rows.
          if (
            kept.thread.sequence === window.sequence &&
            (window.sequence > loaded.window.sequence || window.cursor === loaded.window.cursor)
          ) {
            thread = prependThreadHistory(
              thread,
              {
                items: kept.thread.projection.visibleTurnItems,
                subagents: kept.thread.projection.subagents,
                messages: kept.thread.projection.messages,
              },
              loaded.nextCursor,
            );
            loadedHistory = { ...loaded, window };
          } else if (window.sequence > kept.thread.sequence) {
            const oldest = loaded.restoreThrough ?? kept.thread.projection.visibleTurnItems[0];
            if (oldest && !includesHistoryAnchor(item.projection.visibleTurnItems, oldest)) {
              const { sourceThreadId, sourceItemId } = oldest;
              loadedHistory = {
                window,
                nextCursor: window.cursor,
                restoreThrough: { sourceThreadId, sourceItemId },
              };
            }
          }
        }

        snapshotWindow = window;
        requested = false;
        if (window && thread.historyCursor !== null && loadedHistory?.restoreThrough) {
          requestPage(window, thread.historyCursor, "restore");
        } else {
          Queue.offerUnsafe(requests, null);
        }
        return show({
          thread,
          snapshot: item.snapshotHash ? item : null,
          loadedHistory,
          history: { loading: requested, failed: false },
          error: null,
        });
      };

      type Attempt = Deferred.Deferred<Duration.Input | null>;
      type StreamUpdate =
        | {
            readonly kind: "item";
            readonly attempt: Attempt;
            readonly item: OrchestrationV2ThreadStreamItem;
          }
        | { readonly kind: "eof"; readonly attempt: Attempt }
        | { readonly kind: "unreachable"; readonly error: E };

      const attempt = (): Stream.Stream<StreamUpdate, E, R> =>
        Stream.unwrap(
          Effect.gen(function* () {
            const resync = yield* Deferred.make<Duration.Input | null>();
            activeAttempt = resync;
            const held = view.thread.projection === null ? previous : view;
            // A failed delta always needs a fresh snapshot.
            let cached = deltaResyncs === 0 ? (held?.snapshot ?? null) : null;
            const options = {
              acceptTextDeltas: deltaResyncs < MAX_TEXT_DELTA_RESYNCS,
              ifSnapshotMatches: cached?.snapshotHash ?? null,
            };
            return source.items(options).pipe(
              Stream.interruptWhen(Deferred.await(resync)),
              Stream.map((item): StreamUpdate => {
                // Only the first item can confirm the cache. Use the normal snapshot reducer
                // so the view restores older rows, message records and the paging cursor.
                const next = item.kind === "synchronized" && cached ? cached : item;
                cached = null;
                return { kind: "item", attempt: resync, item: next };
              }),
              Stream.concat(Stream.succeed<StreamUpdate>({ kind: "eof", attempt: resync })),
              Stream.catch((error) =>
                isLinkedThreadUnreachable(error)
                  ? Stream.succeed<StreamUpdate>({ kind: "unreachable", error }).pipe(
                      Stream.ensuring(Deferred.succeed(resync, LINKED_THREAD_RETRY_MS)),
                    )
                  : Stream.fail(error),
              ),
              Stream.concat(
                Stream.unwrap(
                  Deferred.await(resync).pipe(
                    Effect.flatMap((delay) =>
                      delay === null
                        ? Effect.succeed(Stream.empty)
                        : (delay === 0 ? Effect.void : Effect.sleep(delay)).pipe(
                            Effect.as(attempt()),
                          ),
                    ),
                  ),
                ),
              ),
            );
          }),
        );

      const earlier = Stream.fromQueue(requests).pipe(
        Stream.switchMap((request) =>
          request === null
            ? Stream.empty
            : Stream.make({ kind: "loading" as const, request }).pipe(
                Stream.concat(
                  Stream.fromEffect(
                    source.historyPage(request.cursor).pipe(
                      Effect.result,
                      Effect.map((page) => ({ kind: "page" as const, request, page })),
                    ),
                  ),
                ),
              ),
        ),
      );

      // Reduce snapshots, live items and history results in publication order.
      return Stream.merge(attempt(), earlier, { haltStrategy: "left" }).pipe(
        Stream.filterMap((update) => {
          if (update.kind === "eof") {
            Deferred.doneUnsafe(update.attempt, Exit.succeed(null));
            return Result.failVoid;
          }
          if (update.kind === "item") {
            if (update.attempt !== activeAttempt) return Result.failVoid;
            const next = onItem(update.item);
            if (next !== null) return Result.succeed(next);
            deltaResyncs += 1;
            activeAttempt = null;
            Deferred.doneUnsafe(
              update.attempt,
              Exit.succeed(
                deltaResyncs > MAX_TEXT_DELTA_RESYNCS
                  ? subscriptionRetryDelay(
                      THREAD_SUBSCRIPTION_RETRY_DELAY,
                      deltaResyncs - MAX_TEXT_DELTA_RESYNCS - 1,
                    )
                  : 0,
              ),
            );
            return Result.failVoid;
          }
          if (update.kind === "unreachable") return Result.succeed(show({ error: update.error }));
          const { window, cursor } = update.request;
          if (snapshotWindow !== window || view.thread.historyCursor !== cursor) {
            return Result.failVoid;
          }
          if (update.kind === "loading") {
            return view.history.loading
              ? Result.failVoid
              : Result.succeed(show({ history: { loading: true, failed: false } }));
          }
          requested = false;
          const page = update.page;
          if (
            Result.isFailure(page) ||
            page.success.snapshotSequence < window.sequence ||
            (page.success.hasMoreHistory && page.success.nextCursor === cursor)
          ) {
            return Result.succeed(show({ history: { loading: false, failed: true } }));
          }

          const thread = applyThreadHistoryPage(view.thread, cursor, page.success);
          let restoreThrough = view.loadedHistory?.restoreThrough ?? null;
          const nextCursor = thread.historyCursor;
          if (
            restoreThrough !== null &&
            (nextCursor === null ||
              includesHistoryAnchor(thread.projection?.visibleTurnItems ?? [], restoreThrough))
          ) {
            restoreThrough = null;
          }
          if (restoreThrough !== null && nextCursor !== null) {
            requestPage(window, nextCursor, "restore");
          } else if (
            update.request.kind === "earlier" &&
            nextCursor !== null &&
            nextCursor !== cursor
          ) {
            const nextBudget = nextEarlierHistoryContinuationBudget(
              page.success,
              update.request.budget,
            );
            if (nextBudget !== null) {
              requestPage(window, nextCursor, "earlier", nextBudget);
            }
          }
          return Result.succeed(
            show({
              thread,
              loadedHistory: { window, nextCursor, restoreThrough },
              history: { loading: requested, failed: false },
            }),
          );
        }),
      );
    }),
  );

/** Only the environment reading this thread can accept a proposal naming itself. */
export function linkedHandoffProposal(
  projection: OrchestrationV2ThreadProjection | null,
  target: Pick<LinkedThreadTarget, "threadId" | "environmentId" | "viaEnvironmentId">,
) {
  if (
    !projection ||
    projection.thread.id !== target.threadId ||
    target.environmentId === target.viaEnvironmentId ||
    projection.thread.archivedAt !== null ||
    projection.thread.deletedAt !== null ||
    (projection.thread.handoff && projection.thread.handoff.state !== "failed")
  )
    return;
  const row = projection.visibleTurnItems.findLast(
    ({ item, visibility, sourceThreadId }) =>
      visibility === "local" &&
      sourceThreadId === target.threadId &&
      item.type === "handoff_request" &&
      item.threadId === target.threadId &&
      item.handoffStatus === "pending",
  );
  if (
    row?.item.type !== "handoff_request" ||
    row.item.environmentId !== target.viaEnvironmentId ||
    isLinkedThreadWorking(projection)
  )
    return;
  return row.item;
}

// Pin the effort shown at pick time so a changed provider default cannot change the first turn.
export function linkedHandoffModel(picked: ModelSelection, models: readonly ServerProviderModel[]) {
  const model = models.find((candidate) => candidate.slug === picked.model);
  if (!model) return null;
  const descriptors = model.capabilities?.optionDescriptors ?? [];
  const options = [...(picked.options ?? [])];
  for (const descriptor of descriptors) {
    if (!isReasoningSelect(descriptor) || options.some((option) => option.id === descriptor.id))
      continue;
    const value = getProviderOptionCurrentValue(descriptor);
    if (value === undefined) return null;
    options.push({ id: descriptor.id, value });
  }
  for (const { id, value } of options) {
    const descriptor = descriptors.find((candidate) => candidate.id === id);
    if (
      !descriptor ||
      (descriptor.type === "boolean"
        ? typeof value !== "boolean"
        : !selectableProviderOptionChoices(descriptor).some((choice) => choice.id === value))
    )
      return null;
  }
  return createModelSelection(picked.instanceId, picked.model, options);
}
