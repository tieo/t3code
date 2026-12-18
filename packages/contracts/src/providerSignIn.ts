import * as Schema from "effect/Schema";

import { IsoDateTime, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";
import { SignInUrl } from "./providerSetup.ts";

const SignInId = TrimmedNonEmptyString.check(Schema.isMaxLength(128));
const Email = TrimmedNonEmptyString.check(Schema.isMaxLength(320));

/** A provider instance added beside the others, as `t3 providers add` reports it. */
export const ProviderInstanceAddResult = Schema.Struct({
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind,
  /** The instance's own home directory; null for a driver that keeps no per-instance home. */
  homePath: Schema.NullOr(TrimmedNonEmptyString),
  /** False when the instance already existed with this driver and home. */
  created: Schema.Boolean,
  enabled: Schema.Boolean,
});
export type ProviderInstanceAddResult = typeof ProviderInstanceAddResult.Type;

/**
 * Where a sign-in started by `t3 providers sign-in` stands. `waiting_for_code` takes the code (or
 * the redirect URL the browser ended on) through `respond`; `waiting_for_browser` finishes in the
 * browser alone, so the caller only checks `status`.
 */
export const ProviderSignInState = Schema.Literals([
  "starting",
  "waiting_for_code",
  "waiting_for_browser",
  "waiting_in_terminal",
  "verifying",
  "signed_in",
  "signed_in_as_other_account",
  "signed_in_account_unknown",
  "failed",
  "cancelled",
  "expired",
]);
export type ProviderSignInState = typeof ProviderSignInState.Type;

export const ProviderSignInMethod = Schema.Literals([
  "code",
  "deviceCode",
  "browser",
  "credentials",
  "terminal",
]);
export type ProviderSignInMethod = typeof ProviderSignInMethod.Type;

export const ProviderSignIn = Schema.Struct({
  authId: SignInId,
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind,
  state: ProviderSignInState,
  /** The page to open while the sign-in waits on a person; null once it no longer does. */
  url: Schema.NullOr(SignInUrl),
  method: Schema.NullOr(ProviderSignInMethod),
  /** The code to type on the page for a device-code sign-in. */
  userCode: Schema.NullOr(TrimmedNonEmptyString),
  expiresAt: Schema.NullOr(IsoDateTime),
  /** The account the provider reports signed in, once the sign-in finished. */
  accountEmail: Schema.NullOr(Email),
  /** The account the caller said this instance is for, compared on success. */
  expectedEmail: Schema.NullOr(Email),
  /** Whether the instance is enabled now. */
  enabled: Schema.Boolean,
  message: Schema.NullOr(Schema.String),
});
export type ProviderSignIn = typeof ProviderSignIn.Type;

export const ProviderSignInAction = Schema.Literals([
  "start",
  "verify-existing",
  "respond",
  "status",
  "cancel",
]);
export type ProviderSignInAction = typeof ProviderSignInAction.Type;

export const ProviderSignInInput = Schema.Struct({
  action: ProviderSignInAction,
  /** For `start` and `verify-existing`. */
  instanceId: Schema.optionalKey(ProviderInstanceId),
  /** The provider's sign-in method, such as `claudeai` or `console`; default for `start`. */
  methodId: Schema.optionalKey(SignInId),
  /** The account the instance's home was named for. Required for `verify-existing`. */
  expectEmail: Schema.optionalKey(Email),
  /** For `respond`, `status` and `cancel`. */
  authId: Schema.optionalKey(SignInId),
  /**
   * For `respond`: the code or the redirect URL. Never logged. Unchecked here, so a refusal
   * never quotes it back; the server checks its length.
   */
  code: Schema.optionalKey(Schema.String),
});
export type ProviderSignInInput = typeof ProviderSignInInput.Type;

export const ProviderInstanceAddInput = Schema.Struct({
  driver: ProviderDriverKind,
  instanceId: ProviderInstanceId,
  /** Absolute; kept exactly as given. */
  home: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(4_096))),
  displayName: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(128))),
  seatGroup: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(128))),
});
export type ProviderInstanceAddInput = typeof ProviderInstanceAddInput.Type;
