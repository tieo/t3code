import { resolveEnvironmentUrl } from "@t3tools/shared/advertisedEndpoint";
import * as Device from "expo-device";

import {
  androidServerPushModule,
  appScheme,
  type ServerPushRegistration,
} from "./androidNotifications";
import { WEB_PUSH_RENEW_PATH } from "@t3tools/contracts/webPush";

/**
 * Android receives a server's own Web Push alerts through a UnifiedPush distributor such as
 * the ntfy app: no T3 Connect account, relay or Google services. Each environment registers
 * separately because each server signs its pushes with its own VAPID key.
 */
const REGISTRATION_TIMEOUT_MS = 30_000;

type ServerPushSupport = "unsupported" | "no-distributor" | "supported";

export function serverPushSupport(): ServerPushSupport {
  const native = androidServerPushModule();
  if (native === null) return "unsupported";
  return (native.serverPushDistributors?.() ?? []).length > 0 ? "supported" : "no-distributor";
}

type ServerPushEndpoint = {
  readonly endpoint: string;
  readonly keys: { readonly p256dh: string; readonly auth: string };
};

function endpointFrom(registration: ServerPushRegistration | null): ServerPushEndpoint | null {
  return registration !== null && "endpoint" in registration
    ? {
        endpoint: registration.endpoint,
        keys: { p256dh: registration.p256dh, auth: registration.auth },
      }
    : null;
}

/** This phone's endpoint for an environment, if the distributor gave it one. */
export function currentServerPushEndpoint(environmentId: string): ServerPushEndpoint | null {
  return endpointFrom(androidServerPushModule()?.serverPushEndpoint?.(environmentId) ?? null);
}

/** Rejections carry the distributor's reason code (TIMEOUT, or a connector FailedReason). */
const registrationError = (reason: string) => new Error(reason);

/**
 * Registers this phone with the distributor for one environment and resolves with the endpoint
 * the server should push to. The distributor answers asynchronously, so this waits for its event.
 */
export function registerServerPush(input: {
  readonly environmentId: string;
  readonly publicKey: string;
}): Promise<ServerPushEndpoint> {
  const native = androidServerPushModule();
  if (native?.serverPushRegister === undefined || native.addListener === undefined) {
    return Promise.reject(registrationError("UNSUPPORTED"));
  }
  const instance = input.environmentId;
  return new Promise<ServerPushEndpoint>((resolve, reject) => {
    const settle = (registration: ServerPushRegistration | null) => {
      if (registration === null) return;
      cleanup();
      const endpoint = endpointFrom(registration);
      if (endpoint !== null) resolve(endpoint);
      else reject(registrationError("failure" in registration ? registration.failure : "UNKNOWN"));
    };
    const subscription = native.addListener?.("onServerPushChange", (event) => {
      if (event.instance === instance) settle(native.serverPushEndpoint?.(instance) ?? null);
    });
    const timer = setTimeout(() => {
      cleanup();
      reject(registrationError("TIMEOUT"));
    }, REGISTRATION_TIMEOUT_MS);
    const cleanup = () => {
      clearTimeout(timer);
      subscription?.remove();
    };
    native
      .serverPushRegister?.(instance, input.publicKey, serverPushDeviceLabel(), appScheme())
      .catch((error: unknown) => {
        cleanup();
        reject(error);
      });
  });
}

export function unregisterServerPush(environmentId: string): void {
  androidServerPushModule()?.serverPushUnregister?.(environmentId);
}

const FORGET_TIMEOUT_MS = 5_000;

/**
 * Drops this phone's registration for an environment, after asking its server to stop pushing
 * (bounded, so an unreachable server never holds up a removal).
 */
export async function forgetServerPush(
  environmentId: string,
  unsubscribe: (endpoint: string) => Promise<unknown>,
): Promise<void> {
  const endpoint = currentServerPushEndpoint(environmentId)?.endpoint;
  if (endpoint === undefined) return;
  await Promise.race([
    unsubscribe(endpoint).catch(() => undefined),
    new Promise((resolve) => setTimeout(resolve, FORGET_TIMEOUT_MS)),
  ]);
  unregisterServerPush(environmentId);
}

/** The environments this phone holds a distributor registration for. */
export function serverPushInstances(): ReadonlyArray<string> {
  return androidServerPushModule()?.serverPushInstances?.() ?? [];
}

/**
 * Lets the native push receiver move the subscription itself when the distributor hands out
 * a new endpoint while the app is closed.
 */
export function rememberServerPushRenewal(input: {
  readonly environmentId: string;
  readonly httpBaseUrl: string;
  readonly renewToken: string;
}): void {
  androidServerPushModule()?.serverPushSetRenewal?.(
    input.environmentId,
    resolveEnvironmentUrl(input.httpBaseUrl, WEB_PUSH_RENEW_PATH).href,
    input.renewToken,
  );
}

/** What a subscribe call sends for this phone's endpoint. */
export function serverPushSubscribeInput(endpoint: ServerPushEndpoint) {
  return {
    ...endpoint,
    label: serverPushDeviceLabel(),
    kinds: ["input", "completion"] as const,
    renewable: true,
  };
}

/** Names this phone in the server's device list and in the distributor. */
export function serverPushDeviceLabel(): string {
  const model = Device.modelName?.trim();
  // oxlint-disable-next-line t3code/no-untranslated-copy -- device label stored on the server and shown to every client
  return model ? `T3 Code on ${model}` : "T3 Code on Android";
}

/**
 * The row's state: on only while this phone holds an endpoint the server also lists, so a
 * server that dropped the subscription (404/410) or a distributor that lost it shows off.
 */
export function serverPushOn(
  local: ServerPushEndpoint | null,
  serverEndpoints: ReadonlyArray<string> | null,
): boolean | null {
  if (local === null) return false;
  if (serverEndpoints === null) return null;
  return serverEndpoints.includes(local.endpoint);
}
