import * as Device from "expo-device";

import {
  androidServerPushModule,
  appScheme,
  type ServerPushRegistration,
} from "./androidNotifications";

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
