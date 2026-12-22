import { passkeys } from "@clerk/electron/passkeys";
import { ClerkProvider } from "@clerk/electron/react";
import { useClerk } from "@clerk/react";
import type { ReactNode } from "react";
import { useEffect } from "react";

import { ManagedRelayAuthProvider } from "../../cloud/managedAuth";
import { clerkAppearance } from "./clerkAppearance";
import { suppressClerkPasskeySupport } from "./passkeyOrigin";

/** Without the native bridge the renderer's WebAuthn cannot satisfy the RP ID on the app origin. */
function PasskeySupportGuard() {
  const clerk = useClerk();
  useEffect(() => {
    if (clerk.loaded && !nativePasskeysSupported()) {
      suppressClerkPasskeySupport(clerk);
    }
  }, [clerk]);
  return null;
}

/** Load only lazily inside desktop; clerk-js is statically bundled and would otherwise enter every
 * client's startup graph. */
// The native passkey bridge exists only on darwin/win32; wiring it on Linux
// makes Clerk offer a security-key sign-in whose initiation can only fail.
export function nativePasskeysSupported(): boolean {
  const uaData = (navigator as { userAgentData?: { platform?: string } }).userAgentData;
  const platform = uaData?.platform ?? navigator.platform ?? "";
  return (
    platform === "macOS" ||
    platform === "Windows" ||
    platform.startsWith("Mac") ||
    platform.startsWith("Win")
  );
}

export default function ElectronManagedAuthShell({
  publishableKey,
  children,
}: {
  readonly publishableKey: string;
  readonly children: ReactNode;
}) {
  return (
    <ClerkProvider
      appearance={clerkAppearance}
      publishableKey={publishableKey}
      passkeys={nativePasskeysSupported() ? passkeys : undefined}
    >
      <PasskeySupportGuard />
      <ManagedRelayAuthProvider>{children}</ManagedRelayAuthProvider>
    </ClerkProvider>
  );
}
