import { describe, expect, it } from "vite-plus/test";

import { originCanSatisfyClerkRpId, suppressClerkPasskeySupport } from "./passkeyOrigin";

// pk_test_ + base64("clerk.example.com$"), the shape clerkFrontendApiHostnameFromPublishableKey decodes.
const publishableKey = `pk_test_${btoa("clerk.example.com$")}`;

describe("originCanSatisfyClerkRpId", () => {
  it("accepts the frontend API hostname and its subdomains", () => {
    expect(originCanSatisfyClerkRpId("clerk.example.com", publishableKey)).toBe(true);
    expect(originCanSatisfyClerkRpId("app.clerk.example.com", publishableKey)).toBe(true);
  });

  it("rejects loopback, IP and unrelated hosts", () => {
    expect(originCanSatisfyClerkRpId("127.0.0.1", publishableKey)).toBe(false);
    expect(originCanSatisfyClerkRpId("localhost", publishableKey)).toBe(false);
    expect(originCanSatisfyClerkRpId("::1", publishableKey)).toBe(false);
    expect(originCanSatisfyClerkRpId("t3.example.org", publishableKey)).toBe(false);
    expect(originCanSatisfyClerkRpId("notclerk.example.com", publishableKey)).toBe(false);
  });

  it("fails open on a malformed publishable key", () => {
    expect(originCanSatisfyClerkRpId("127.0.0.1", "not-a-key")).toBe(true);
  });
});

describe("suppressClerkPasskeySupport", () => {
  it("reports every WebAuthn support probe as unsupported", async () => {
    const clerk: Record<string, unknown> = {};
    suppressClerkPasskeySupport(clerk);
    const internals = clerk as {
      __internal_isWebAuthnSupported: () => boolean;
      __internal_isWebAuthnAutofillSupported: () => Promise<boolean>;
      __internal_isWebAuthnPlatformAuthenticatorSupported: () => Promise<boolean>;
    };
    expect(internals.__internal_isWebAuthnSupported()).toBe(false);
    expect(await internals.__internal_isWebAuthnAutofillSupported()).toBe(false);
    expect(await internals.__internal_isWebAuthnPlatformAuthenticatorSupported()).toBe(false);
  });
});
