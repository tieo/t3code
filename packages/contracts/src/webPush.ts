import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

/** What a thread push announces: it waits on the user, or its run finished or failed. */
export const WebPushNotificationKind = Schema.Literals(["input", "completion"]);
export type WebPushNotificationKind = typeof WebPushNotificationKind.Type;

const Base64Url = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]+$/));

// Public HTTPS push services only (browsers' or UnifiedPush servers such as ntfy), so a client
// that may subscribe cannot make the server post into its own network. The server also checks
// each address a name resolves to as it connects.
const PRIVATE_NAME =
  /(?:^|\.)(?:localhost|local|internal|intranet|lan|home|corp|private|home\.arpa)$/;

export function isPushServiceEndpoint(endpoint: string): boolean {
  if (!URL.canParse(endpoint)) return false;
  const url = new URL(endpoint);
  // "localhost." names the same host as "localhost".
  const host = url.hostname.toLowerCase().replace(/\.+$/, "");
  return (
    url.protocol === "https:" &&
    url.port === "" &&
    url.username === "" &&
    url.password === "" &&
    host.includes(".") &&
    !host.startsWith("[") &&
    !/^[\d.]+$/.test(host) &&
    !PRIVATE_NAME.test(host)
  );
}

export const WebPushSubscribeInput = Schema.Struct({
  /** The device's push endpoint: a browser's push service or a UnifiedPush server. */
  endpoint: Schema.String.check(
    Schema.isMaxLength(2048),
    Schema.makeFilter((endpoint) => isPushServiceEndpoint(endpoint) || "not a public push service"),
  ),
  keys: Schema.Struct({
    /** An uncompressed P-256 point: 65 bytes, 87 base64url characters. */
    p256dh: Base64Url.check(Schema.isMinLength(87), Schema.isMaxLength(87)),
    /** A 16-byte secret: 22 base64url characters. */
    auth: Base64Url.check(Schema.isMinLength(22), Schema.isMaxLength(22)),
  }),
  /** Names the device in the server's list, such as the browser and platform. */
  label: TrimmedNonEmptyString.check(Schema.isMaxLength(100)),
  kinds: Schema.Array(WebPushNotificationKind),
  /**
   * Asks for a renew token, for a device whose endpoint can change while its app is closed
   * (UnifiedPush). Such a subscription lapses unless the device confirms it again within
   * the server's window, since a UnifiedPush server never reports an uninstalled app.
   */
  renewable: Schema.optionalKey(Schema.Boolean),
});
export type WebPushSubscribeInput = typeof WebPushSubscribeInput.Type;

export const WebPushSubscribeResult = Schema.Struct({
  /** Lets the device move its subscription to a new endpoint over `WEB_PUSH_RENEW_PATH`. */
  renewToken: Schema.optionalKey(Schema.String),
});
export type WebPushSubscribeResult = typeof WebPushSubscribeResult.Type;

/** Where a device posts a `WebPushRenewInput` when its endpoint changed while its app was closed. */
export const WEB_PUSH_RENEW_PATH = "/api/web-push/renew";

export const WebPushRenewInput = Schema.Struct({
  renewToken: Schema.String.check(Schema.isMaxLength(200)),
  endpoint: WebPushSubscribeInput.fields.endpoint,
  keys: WebPushSubscribeInput.fields.keys,
});
export type WebPushRenewInput = typeof WebPushRenewInput.Type;

export const WebPushUnsubscribeInput = Schema.Struct({ endpoint: Schema.String });
export type WebPushUnsubscribeInput = typeof WebPushUnsubscribeInput.Type;

export const WebPushPublicKey = Schema.Struct({
  /** The VAPID public key, an uncompressed P-256 point in base64url: `applicationServerKey`. */
  publicKey: Base64Url,
});
export type WebPushPublicKey = typeof WebPushPublicKey.Type;

export const WebPushSubscriptionInfo = Schema.Struct({
  endpoint: Schema.String,
  label: Schema.String,
  kinds: Schema.Array(WebPushNotificationKind),
  createdAt: Schema.String,
  lastSuccessAt: Schema.NullOr(Schema.String),
  lastErrorAt: Schema.NullOr(Schema.String),
  lastError: Schema.NullOr(Schema.String),
});
export type WebPushSubscriptionInfo = typeof WebPushSubscriptionInfo.Type;

export const WebPushSubscriptionList = Schema.Struct({
  subscriptions: Schema.Array(WebPushSubscriptionInfo),
});
export type WebPushSubscriptionList = typeof WebPushSubscriptionList.Type;

/** The decrypted push message the web app's service worker shows. */
export const WebPushMessage = Schema.Struct({
  version: Schema.Literal(1),
  kind: WebPushNotificationKind,
  environmentId: Schema.String,
  threadId: Schema.String,
  title: Schema.String,
  body: Schema.String,
  /** The thread's app path, relative to the web app's base. */
  path: Schema.String,
  /** Repeats for one thread replace each other on the device. */
  tag: Schema.String,
  /** The Android alert group, shared with the relay's pushes so one thread shows one alert. */
  group: Schema.String,
  /** When the alert was queued, in epoch milliseconds; a device drops one older than it shows. */
  at: Schema.Number,
});
export type WebPushMessage = typeof WebPushMessage.Type;

export class WebPushError extends Schema.TaggedError<WebPushError>()("WebPushError", {
  operation: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Could not ${this.operation} push notifications.`;
  }
}
