import { PROVIDER_DEFINITIONS } from "@t3tools/contracts/model";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { describe, expect, it } from "vite-plus/test";

import { getProviderSendBlockReason, getProviderSummary } from "./providerStatus.ts";

const provider: ServerProvider = {
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated", label: "ChatGPT" },
  checkedAt: "2026-08-23T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
};

describe("getProviderSummary", () => {
  it("does not hide a provider error behind a previous authenticated state", () => {
    expect(
      getProviderSummary({
        ...provider,
        status: "error",
        message: "The provider process failed to start.",
      }),
    ).toEqual({
      headline: "Unavailable",
      detail: "The provider process failed to start.",
    });
  });

  it("keeps authentication failures actionable when their provider status is error", () => {
    expect(
      getProviderSummary({
        ...provider,
        status: "error",
        auth: { status: "unauthenticated" },
        message: "Run codex login.",
      }),
    ).toEqual({
      headline: "Not authenticated",
      detail: "Run codex login.",
    });
  });
});

describe("getProviderSendBlockReason", () => {
  it.each(Object.keys(PROVIDER_DEFINITIONS))("uses explicit sign-in state for %s", (kind) => {
    const snapshot = { ...provider, driver: ProviderDriverKind.make(kind) };
    expect(
      getProviderSendBlockReason({ ...snapshot, auth: { status: "unauthenticated" } }, "model"),
    ).toMatch(/^Sign in to /);
    expect(
      getProviderSendBlockReason({ ...snapshot, auth: { status: "unknown" } }, "model"),
    ).toBeNull();
    expect(
      getProviderSendBlockReason(
        {
          ...snapshot,
          installed: false,
          status: "warning",
          auth: { status: "unknown" },
        },
        "model",
      ),
    ).toBeNull();
  });

  it("preserves a confirmed refusal independently of sign-in state", () => {
    const snapshot: ServerProvider = {
      ...provider,
      availability: "unavailable",
      unavailableReason: "Verify your account.",
      auth: { status: "unknown" },
    };
    expect(getProviderSendBlockReason(snapshot, "model")).toBe("Verify your account.");
    expect(
      getProviderSendBlockReason({ ...snapshot, unknownSince: provider.checkedAt }, "model"),
    ).toBeNull();
  });

  it("only rejects a missing model from a complete account catalog", () => {
    const snapshot: ServerProvider = {
      ...provider,
      driver: ProviderDriverKind.make("antigravity"),
      models: [{ slug: "gemini-pro", name: "Gemini Pro", isCustom: false, capabilities: null }],
    };
    expect(getProviderSendBlockReason(snapshot, "removed")).toContain("no longer available");
    expect(getProviderSendBlockReason(snapshot, "antigravity-default")).toBeNull();
    expect(
      getProviderSendBlockReason({ ...snapshot, modelsIncomplete: true }, "removed"),
    ).toBeNull();
    expect(getProviderSendBlockReason(provider, "custom-model")).toBeNull();
  });

  it("lets a pool, gateway and stale snapshot send without an individual sign-in", () => {
    const signedOut = { ...provider, auth: { status: "unauthenticated" as const } };
    expect(getProviderSendBlockReason(signedOut, "model", undefined, "pool")).toBeNull();
    expect(
      getProviderSendBlockReason(
        {
          ...signedOut,
          auth: { ...signedOut.auth, type: "customEndpoint" },
        },
        "model",
      ),
    ).toBeNull();
    expect(
      getProviderSendBlockReason({ ...signedOut, unknownSince: provider.checkedAt }, "model"),
    ).toBeNull();
  });
});
