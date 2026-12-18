import Constants from "expo-constants";
import { type EventSubscription, requireOptionalNativeModule } from "expo";
import { Linking, Platform } from "react-native";

interface AndroidAgentNotifications {
  configure(deviceId: string, userId: string, scheme: string, ongoingEnabled: boolean): void;
  clear(): void;
  setThreadOnScreen?(path: string | null): void;
  openLiveUpdateSettings?(): boolean;
  showShowcaseActivity?(scheme: string, data: Record<string, string>): void;
  serverPushDistributors?(): string[];
  serverPushEndpoint?(instance: string): ServerPushRegistration | null;
  serverPushRegister?(
    instance: string,
    vapid: string,
    label: string,
    scheme: string,
  ): Promise<void>;
  serverPushUnregister?(instance: string): void;
  serverPushInstances?(): string[];
  serverPushSetRenewal?(instance: string, renewUrl: string, token: string): void;
  addListener?(
    event: "onServerPushChange",
    listener: (event: { readonly instance: string }) => void,
  ): EventSubscription;
}

/** What the push distributor gave one environment's registration: its endpoint and keys, or why not. */
export type ServerPushRegistration =
  | { readonly endpoint: string; readonly p256dh: string; readonly auth: string }
  | { readonly failure: string };

const native =
  Platform.OS === "android"
    ? requireOptionalNativeModule<AndroidAgentNotifications>("T3AgentNotifications")
    : null;

export function supportsAndroidAgentNotifications(): boolean {
  return typeof native?.configure === "function" && typeof native?.clear === "function";
}

export function androidServerPushModule() {
  return typeof native?.serverPushRegister === "function" ? native : null;
}

export function appScheme(): string {
  const scheme = Constants.expoConfig?.scheme;
  return (Array.isArray(scheme) ? scheme[0] : scheme) ?? "t3code";
}

export function configureAndroidAgentNotifications(
  deviceId: string,
  userId: string,
  ongoingEnabled: boolean,
): void {
  native?.configure?.(deviceId, userId, appScheme(), ongoingEnabled);
}

export function showAndroidShowcaseAgentActivity(data: Record<string, string>): boolean {
  if (!native?.showShowcaseActivity) return false;
  native.showShowcaseActivity(appScheme(), data);
  return true;
}

export function clearAndroidAgentNotifications(): void {
  native?.clear?.();
}

export function setAndroidThreadOnScreen(path: string | null): void {
  native?.setThreadOnScreen?.(path);
}

export function supportsAndroidLiveUpdateSettings(): boolean {
  return Platform.OS === "android" && Number(Platform.Version) >= 36;
}

export async function openAndroidLiveUpdateSettings(): Promise<void> {
  if (!native?.openLiveUpdateSettings?.()) {
    await Linking.openSettings();
  }
}
