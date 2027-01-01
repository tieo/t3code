import { ClerkProvider, useClerk } from "@clerk/react";
import { clerkJSScriptUrl, clerkUIScriptUrl } from "@clerk/react/internal";
import type { ReactNode } from "react";
import { useEffect } from "react";

import { ManagedRelayAuthProvider } from "../../cloud/managedAuth";
import { clerkAppearance } from "./clerkAppearance";
import { preloadClerkScript } from "./preloadClerkScript";
import { originCanSatisfyClerkRpId, suppressClerkPasskeySupport } from "./passkeyOrigin";

/** Where the page origin cannot satisfy Clerk's RP ID, no security-key ceremony can succeed. */
function PasskeyOriginGuard({ publishableKey }: { readonly publishableKey: string }) {
  const clerk = useClerk();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- sets WebAuthn support on the loaded Clerk instance, which the sign-in UI reads outside React
  useEffect(() => {
    if (clerk.loaded && !originCanSatisfyClerkRpId(window.location.hostname, publishableKey)) {
      suppressClerkPasskeySupport(clerk);
    }
  }, [clerk, publishableKey]);
  return null;
}

/** Lazy-load Clerk so cloudless local mode never downloads it. */
export default function BrowserManagedAuthShell({
  publishableKey,
  children,
}: {
  readonly publishableKey: string;
  readonly children: ReactNode;
}) {
  preloadClerkScript(clerkJSScriptUrl({ publishableKey }));
  preloadClerkScript(clerkUIScriptUrl({ publishableKey }));
  return (
    <ClerkProvider appearance={clerkAppearance} publishableKey={publishableKey}>
      <PasskeyOriginGuard publishableKey={publishableKey} />
      <ManagedRelayAuthProvider>{children}</ManagedRelayAuthProvider>
    </ClerkProvider>
  );
}
