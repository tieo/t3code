import { environmentBasePath } from "@t3tools/shared/advertisedEndpoint";
import {
  type AuthEnvironmentScope,
  AuthStandardClientScopes,
  sessionGrantsScope,
  type SessionGrantInput,
} from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PeerLinkForwardPairingResult } from "@t3tools/contracts/peerLink";

/** The standard client permissions `session` lacks, in their usual order. */
export function missingStandardScopes(
  session: SessionGrantInput,
): ReadonlyArray<AuthEnvironmentScope> {
  return AuthStandardClientScopes.filter((scope) => !sessionGrantsScope(session, scope));
}

/**
 * How this client reaches an environment, which decides where a pairing code that widens its
 * access goes. Through a forward, the code is the linked machine's and the forwarding
 * environment redeems it, since the forward's own session there caps what any client gets.
 */
export type AccessRoute =
  /** The environment that served this web app; its session is the page's own. */
  | { readonly kind: "primary" }
  | { readonly kind: "direct"; readonly httpBaseUrl: string }
  | {
      readonly kind: "forward";
      readonly httpBaseUrl: string;
      readonly viaEnvironmentId: EnvironmentId;
      readonly viaHttpBaseUrl: string;
    };

export function resolveAccessRoute(input: {
  readonly environmentId: EnvironmentId;
  readonly primaryEnvironmentId: EnvironmentId | null;
  /** Where this client reaches the environment now. */
  readonly httpBaseUrl: string | null;
  /** Where this client reaches each of its other environments now. */
  readonly connections: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly httpBaseUrl: string;
  }>;
}): AccessRoute | null {
  if (input.environmentId === input.primaryEnvironmentId) return { kind: "primary" };
  if (input.httpBaseUrl === null) return null;
  const url = new URL(input.httpBaseUrl);
  if (environmentBasePath(url.pathname) === "/") {
    return { kind: "direct", httpBaseUrl: input.httpBaseUrl };
  }
  // Only the environment at the root of the same origin forwards a path there.
  const via = input.connections.find((connection) => {
    if (connection.environmentId === input.environmentId) return false;
    const candidate = new URL(connection.httpBaseUrl);
    return candidate.origin === url.origin && environmentBasePath(candidate.pathname) === "/";
  });
  return via === undefined
    ? null
    : {
        kind: "forward",
        httpBaseUrl: input.httpBaseUrl,
        viaEnvironmentId: via.environmentId,
        viaHttpBaseUrl: via.httpBaseUrl,
      };
}

export type AccessRepairOutcome =
  | { readonly type: "paired" }
  /** Nothing this client may redeem covers what is missing: a code from the machine is needed. */
  | { readonly type: "needs_code" }
  | { readonly type: "code_refused" }
  | { readonly type: "failed" };

/**
 * Pairs a listed environment again, in place, so its entry keeps its id, threads and drafts.
 * Proof of the owner's rights is the same as a first pairing: a one-time code minted on that
 * machine. Through a forward, an empty code asks the forward for what it already holds, which
 * covers a client that was paired before someone widened the forward.
 */
export async function repairEnvironmentAccess(options: {
  readonly route: AccessRoute;
  readonly pairingCode: string | null;
  readonly missing: ReadonlyArray<AuthEnvironmentScope>;
  /** Replaces the page's own session; only for the primary environment. */
  readonly pairPrimary: (pairingCode: string) => Promise<boolean>;
  /** Pairs at `host` and saves the credential on the listed entry. */
  readonly pair: (input: {
    readonly host: string;
    readonly pairingCode: string;
  }) => Promise<boolean>;
  readonly requestForwardPairing: (
    viaEnvironmentId: EnvironmentId,
    pairingCode: string | null,
  ) => Promise<PeerLinkForwardPairingResult | null>;
}): Promise<AccessRepairOutcome> {
  const { route, pairingCode } = options;
  const done = (paired: boolean): AccessRepairOutcome =>
    paired ? { type: "paired" } : { type: "failed" };
  if (route.kind !== "forward") {
    if (pairingCode === null) return { type: "needs_code" };
    return route.kind === "primary"
      ? done(await options.pairPrimary(pairingCode))
      : done(await options.pair({ host: route.httpBaseUrl, pairingCode }));
  }
  const forward = await options.requestForwardPairing(route.viaEnvironmentId, pairingCode);
  if (forward === null) return { type: "failed" };
  if (forward.type === "unsupported") {
    if (forward.reason === "needs_code") return { type: "needs_code" };
    if (forward.reason === "code_refused") return { type: "code_refused" };
    return { type: "failed" };
  }
  // The credential carries exactly what the forward holds there; it expires unused in minutes.
  if (pairingCode === null && !options.missing.every((scope) => forward.scopes.includes(scope))) {
    return { type: "needs_code" };
  }
  const host = new URL(forward.path, new URL(route.viaHttpBaseUrl).origin).toString();
  return done(await options.pair({ host, pairingCode: forward.credential }));
}
