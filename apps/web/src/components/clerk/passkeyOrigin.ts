import { clerkFrontendApiHostnameFromPublishableKey } from "@t3tools/shared/relayAuth";

/**
 * Whether a WebAuthn ceremony can succeed from this hostname: Clerk's RP ID is
 * the frontend API hostname, accepted only when it equals the origin hostname
 * or is a registrable suffix of it. Loopback and IP origins never satisfy it.
 */
export function originCanSatisfyClerkRpId(hostname: string, publishableKey: string): boolean {
  let rpId: string;
  try {
    rpId = clerkFrontendApiHostnameFromPublishableKey(publishableKey);
  } catch {
    return true;
  }
  return hostname === rpId || hostname.endsWith(`.${rpId}`);
}

interface PasskeySupportInternals {
  __internal_isWebAuthnSupported?: () => boolean;
  __internal_isWebAuthnAutofillSupported?: () => Promise<boolean>;
  __internal_isWebAuthnPlatformAuthenticatorSupported?: () => Promise<boolean>;
}

/**
 * Report WebAuthn as unsupported to Clerk where no ceremony can succeed, so
 * the sign-in UI does not offer a security-key entry that can only fail.
 */
export function suppressClerkPasskeySupport(clerk: object): void {
  const internals = clerk as PasskeySupportInternals;
  internals.__internal_isWebAuthnSupported = () => false;
  internals.__internal_isWebAuthnAutofillSupported = async () => false;
  internals.__internal_isWebAuthnPlatformAuthenticatorSupported = async () => false;
}
