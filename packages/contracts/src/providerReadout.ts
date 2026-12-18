import * as Schema from "effect/Schema";

import { IsoDateTime, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";
import { ServerProviderUsageLimits } from "./providerUsageLimits.ts";
import { ServerProviderAuthStatus, ServerProviderState } from "./server.ts";

/** One provider instance's account and limits, as `t3 providers` prints them for other programs. */
export const ProviderReadout = Schema.Struct({
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind,
  enabled: Schema.Boolean,
  /**
   * The home directory set in the instance's settings, such as `CLAUDE_CONFIG_DIR`. Null when the
   * instance uses its driver's default home; absent when unknown, as from older servers.
   */
  homePath: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
  /**
   * The absolute home folder the instance really uses on its host: the configured one, else the
   * provider's own default there. Null for a driver without a home per instance; absent when
   * unknown, as for an instance that did not start or from older servers.
   */
  resolvedHomePath: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
  status: ServerProviderState,
  /** Why `status` is error or warning, in the provider's words; absent for other statuses. */
  message: Schema.optionalKey(TrimmedNonEmptyString),
  /** Where the account can ask to get its access back, when the provider revoked it. */
  accessRecovery: Schema.optionalKey(
    Schema.Struct({
      kind: Schema.optionalKey(Schema.Literal("verification")),
      label: TrimmedNonEmptyString,
      url: TrimmedNonEmptyString,
      deniedAt: Schema.optionalKey(IsoDateTime),
      unknownSince: Schema.optionalKey(IsoDateTime),
    }),
  ),
  auth: Schema.Struct({
    status: ServerProviderAuthStatus,
    email: Schema.NullOr(TrimmedNonEmptyString),
    /** Why `email` is null, in the provider's terms; absent when the email is simply not read yet. */
    emailUnavailable: Schema.optional(TrimmedNonEmptyString),
  }),
  /** Null until the provider has reported limits or said it has none. */
  usageLimits: Schema.NullOr(ServerProviderUsageLimits),
});
export type ProviderReadout = typeof ProviderReadout.Type;

/** The driver's default native sign-in storage before any instance overrides. */
export const ProviderCredentialScope = Schema.Literals([
  "per-home",
  "per-instance",
  "shared",
  "unknown",
]);
export type ProviderCredentialScope = typeof ProviderCredentialScope.Type;

export const ProviderNativeSignIn = Schema.Literals([
  "supported",
  "requires-enabled",
  "unsupported",
]);
export type ProviderNativeSignIn = typeof ProviderNativeSignIn.Type;

export const ProviderDriverReadout = Schema.Struct({
  driver: ProviderDriverKind,
  credentialScope: ProviderCredentialScope,
  /** Whether `t3 providers add --home` accepts a path for this driver. */
  acceptsHome: Schema.Boolean,
  /** Whether T3 can start native sign-in, including before the instance is enabled for work. */
  nativeSignIn: Schema.optionalKey(ProviderNativeSignIn),
});
export type ProviderDriverReadout = typeof ProviderDriverReadout.Type;

export const ProvidersReadout = Schema.Struct({
  /** Pass back as `after` to wait for a change in the readout. */
  revision: TrimmedNonEmptyString,
  providers: Schema.Array(ProviderReadout),
  /** Includes registered drivers without instances. Absent on servers predating this field. */
  drivers: Schema.optionalKey(Schema.Array(ProviderDriverReadout)),
});
export type ProvidersReadout = typeof ProvidersReadout.Type;

export const ProvidersReadoutQuery = Schema.Struct({
  /** A revision already seen: the request returns once the readout differs, or after a wait. */
  after: Schema.optionalKey(TrimmedNonEmptyString),
});
export type ProvidersReadoutQuery = typeof ProvidersReadoutQuery.Type;

export const ProviderCatalogQuery = Schema.Struct({
  cwd: Schema.optionalKey(TrimmedNonEmptyString),
});

export const ProvidersCatalog = Schema.Struct({
  expectedInstances: Schema.Array(ProviderInstanceId),
  catalogs: Schema.Array(
    Schema.Struct({
      instanceId: ProviderInstanceId,
      driver: ProviderDriverKind,
      enabled: Schema.Boolean,
      availability: Schema.Literals(["available", "unavailable", "unknown"]),
      state: Schema.Literals(["ready", "pending", "unavailable"]),
      scope: Schema.Literals(["machine", "workspace"]),
      cwd: Schema.NullOr(TrimmedNonEmptyString),
      checkedAt: IsoDateTime,
      skills: Schema.Array(
        Schema.Struct({
          name: TrimmedNonEmptyString,
          enabled: Schema.Boolean,
          userInvocable: Schema.Boolean,
        }),
      ),
      slashCommands: Schema.Array(TrimmedNonEmptyString),
    }),
  ),
});
export type ProvidersCatalog = typeof ProvidersCatalog.Type;
