import { AuthGrantScope, AuthStandardClientScopes } from "@t3tools/contracts/auth";
import * as Flag from "effect/cli/Flag";

export const authScopesFlag = (defaults: ReadonlyArray<AuthGrantScope>) =>
  Flag.Literals("scope", AuthGrantScope.literals).pipe(
    Flag.withDescription(
      `Authorization scope to grant. Repeat for multiple scopes; replaces the default set: ${defaults.join(", ")}.`,
    ),
    Flag.atLeast(0),
    Flag.map((scopes) => [...new Set(scopes.length > 0 ? scopes : defaults)]),
  );

/**
 * Says which standard client permissions a pairing leaves out. A client paired with it, or a
 * forward that redeems it for every client behind it, holds no more than the code grants.
 */
export function narrowPairingNote(scopes: ReadonlyArray<AuthGrantScope>): string | null {
  const missing = AuthStandardClientScopes.filter((scope) => !scopes.includes(scope));
  return missing.length === 0
    ? null
    : `This code grants less than a standard client. Missing: ${missing.join(", ")}.`;
}
