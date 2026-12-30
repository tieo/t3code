import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "@effect/vitest";

import {
  type AccessRoute,
  missingStandardScopes,
  repairEnvironmentAccess,
  resolveAccessRoute,
} from "./accessRepair.ts";
import {
  type AuthEnvironmentScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  AuthStandardClientScopes,
} from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PeerLinkForwardPairingResult } from "@t3tools/contracts/peerLink";

const workstation = EnvironmentId.make("workstation");
const hub = EnvironmentId.make("hub");
const THREADS_ONLY = [AuthOrchestrationReadScope, AuthOrchestrationOperateScope] as const;
const forwardRoute: AccessRoute = {
  kind: "forward",
  httpBaseUrl: "https://t3.example.test/peers/workstation/",
  viaEnvironmentId: hub,
  viaHttpBaseUrl: "https://t3.example.test/",
};

const credential = (scopes: ReadonlyArray<AuthEnvironmentScope>): PeerLinkForwardPairingResult => ({
  type: "credential",
  environmentId: workstation,
  label: "workstation",
  path: "/peers/workstation/",
  credential: "client-code",
  expiresAt: DateTime.makeUnsafe(0),
  scopes,
});

const run = (
  route: AccessRoute,
  pairingCode: string | null,
  forward: PeerLinkForwardPairingResult | null,
) => {
  const paired: Array<{ host: string; pairingCode: string }> = [];
  const asked: Array<string | null> = [];
  const outcome = repairEnvironmentAccess({
    route,
    pairingCode,
    missing: missingStandardScopes({ authenticated: true, permissions: THREADS_ONLY }),
    pairPrimary: async () => true,
    pair: async (input) => {
      paired.push(input);
      return true;
    },
    requestForwardPairing: async (_via, code) => {
      asked.push(code);
      return forward;
    },
  });
  return { outcome, paired, asked };
};

describe("missingStandardScopes", () => {
  it("names what a threads-only session lacks, settings included", () => {
    const missing = missingStandardScopes({ authenticated: true, permissions: THREADS_ONLY });
    expect(missing).toContain(AuthSettingsWriteScope);
    expect(missing).toHaveLength(AuthStandardClientScopes.length - THREADS_ONLY.length);
    expect(
      missingStandardScopes({ authenticated: true, permissions: AuthStandardClientScopes }),
    ).toEqual([]);
  });
});

describe("resolveAccessRoute", () => {
  const connections = [
    { environmentId: hub, httpBaseUrl: "https://t3.example.test/" },
    { environmentId: workstation, httpBaseUrl: "https://t3.example.test/peers/workstation/" },
  ];

  it("finds the environment that forwards a path on its own origin", () => {
    expect(
      resolveAccessRoute({
        environmentId: workstation,
        primaryEnvironmentId: null,
        httpBaseUrl: "https://t3.example.test/peers/workstation/",
        connections,
      }),
    ).toEqual(forwardRoute);
  });

  it("treats the page's own environment and a root address apart from a forward", () => {
    expect(
      resolveAccessRoute({
        environmentId: hub,
        primaryEnvironmentId: hub,
        httpBaseUrl: "https://t3.example.test/",
        connections,
      }),
    ).toEqual({ kind: "primary" });
    expect(
      resolveAccessRoute({
        environmentId: workstation,
        primaryEnvironmentId: hub,
        httpBaseUrl: "https://workstation.example.test/",
        connections,
      }),
    ).toEqual({ kind: "direct", httpBaseUrl: "https://workstation.example.test/" });
  });
});

describe("repairEnvironmentAccess", () => {
  it("asks for a code when the forward holds no more than this client", async () => {
    const { outcome, paired } = run(forwardRoute, null, credential(THREADS_ONLY));
    expect(await outcome).toEqual({ type: "needs_code" });
    expect(paired).toEqual([]);
  });

  it("pairs the listed entry again at the forward once the forward holds more", async () => {
    const { outcome, paired, asked } = run(
      forwardRoute,
      null,
      credential(AuthStandardClientScopes),
    );
    expect(await outcome).toEqual({ type: "paired" });
    expect(asked).toEqual([null]);
    expect(paired).toEqual([
      { host: "https://t3.example.test/peers/workstation/", pairingCode: "client-code" },
    ]);
  });

  it("hands the machine's code to the forward, never to the forwarded path", async () => {
    const { outcome, paired, asked } = run(
      forwardRoute,
      "MACHINECODE",
      credential(AuthStandardClientScopes),
    );
    expect(await outcome).toEqual({ type: "paired" });
    expect(asked).toEqual(["MACHINECODE"]);
    expect(paired.map((input) => input.pairingCode)).toEqual(["client-code"]);
  });

  it("reports a refused code", async () => {
    const { outcome } = run(forwardRoute, "WRONG", {
      type: "unsupported",
      environmentId: workstation,
      label: "workstation",
      reason: "code_refused",
    });
    expect(await outcome).toEqual({ type: "code_refused" });
  });

  it("pairs a direct environment at its own address only with a code", async () => {
    const direct: AccessRoute = {
      kind: "direct",
      httpBaseUrl: "https://workstation.example.test/",
    };
    expect(await run(direct, null, null).outcome).toEqual({ type: "needs_code" });
    const { outcome, paired } = run(direct, "MACHINECODE", null);
    expect(await outcome).toEqual({ type: "paired" });
    expect(paired).toEqual([
      { host: "https://workstation.example.test/", pairingCode: "MACHINECODE" },
    ]);
  });
});
