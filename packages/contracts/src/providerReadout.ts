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

export const ProvidersReadout = Schema.Struct({
  /** Changes exactly when `providers` changes; pass it back as `after` to wait for the next change. */
  revision: TrimmedNonEmptyString,
  providers: Schema.Array(ProviderReadout),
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
