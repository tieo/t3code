import { passkeys } from "@clerk/electron/passkeys";
import { ClerkProvider } from "@clerk/electron/react";
import { clerkUIScriptUrl } from "@clerk/react/internal";
import { useClerk } from "@clerk/react";
import type { ReactNode } from "react";
import { useEffect } from "react";

import { ManagedRelayAuthProvider } from "../../cloud/managedAuth";
import { clerkAppearance } from "./clerkAppearance";
import { preloadClerkScript } from "./preloadClerkScript";
import { suppressClerkPasskeySupport } from "./passkeyOrigin";

/** Without the native bridge the renderer's WebAuthn cannot satisfy the RP ID on the app origin. */
function PasskeySupportGuard() {
  const clerk = useClerk();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- sets WebAuthn support on the loaded Clerk instance, which the sign-in UI reads outside React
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
  preloadClerkScript(clerkUIScriptUrl({ publishableKey }));
  return (
    <ClerkProvider
      appearance={clerkAppearance}
      publishableKey={publishableKey}
      {...(nativePasskeysSupported() ? { passkeys } : {})}
    >
      <PasskeySupportGuard />
      <ManagedRelayAuthProvider>{children}</ManagedRelayAuthProvider>
    </ClerkProvider>
  );
}
