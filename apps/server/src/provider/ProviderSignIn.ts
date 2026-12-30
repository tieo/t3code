/**
 * Adds provider instances and signs them in for the `t3 providers` CLI and the `t3_provider_*`
 * MCP tools. Each sign-in runs as an owner of its own so it lasts across calls, and a watcher
 * records its outcome even when the caller is gone.
 */
import { acceptsProviderHome, type ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ServerSettings from "../serverSettings.ts";
import { BUILT_IN_DRIVERS } from "./builtInDrivers.ts";
import * as ProviderAuthService from "./ProviderAuthService.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import {
  defaultInstanceIdForDriver,
  type ProviderDriverKind,
  type ProviderInstanceConfig,
  type ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import type {
  ProviderAuthInteraction,
  ProviderAuthState,
  ProviderSetupError,
} from "@t3tools/contracts/providerSetup";
import type {
  ProviderInstanceAddInput,
  ProviderInstanceAddResult,
  ProviderSignIn as ProviderSignInResult,
  ProviderSignInState,
} from "@t3tools/contracts/providerSignIn";

export class ProviderSignInError extends Schema.TaggedError<ProviderSignInError>()(
  "ProviderSignInError",
  {
    reason: Schema.Literals(["invalid_request", "not_found", "conflict", "unavailable"]),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

/** What `add` needs to know of a driver. */
export interface SignInDriver {
  readonly driverKind: ProviderDriverKind;
  readonly metadata: { readonly supportsMultipleInstances?: boolean };
  readonly defaultConfig: () => unknown;
}

// Both stay under T3 Connect's ~100 s idle drop and an MCP client's own timeout; the
// caller asks `status` for anything that takes longer.
const LINK_WAIT = Duration.seconds(40);
const RESULT_WAIT = Duration.seconds(40);
const INSTANCE_WAIT = Duration.seconds(15);
const CANCEL_WAIT = Duration.seconds(5);
const EMAIL_WAIT = Duration.seconds(30);
const MAX_CODE_LENGTH = 16_384;
// A finished sign-in stays readable this long, so a caller that lost its answer can still read it.
const KEEP_FINISHED = Duration.hours(1);

interface SignInRecord {
  readonly authId: string;
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly owner: string;
  readonly expectedEmail: string | null;
  readonly expiresAt: string | null;
  codeSent: boolean;
  /** How far the flow got, as the watcher saw it. */
  progress: SignInProgress;
  finishedAt: number | undefined;
  readonly outcome: Deferred.Deferred<ProviderSignInResult>;
}

export class ProviderSignIn extends Context.Service<
  ProviderSignIn,
  {
    readonly add: (
      input: ProviderInstanceAddInput,
    ) => Effect.Effect<ProviderInstanceAddResult, ProviderSignInError>;
    readonly start: (input: {
      readonly instanceId: ProviderInstanceId;
      readonly methodId?: string;
      readonly expectEmail?: string;
    }) => Effect.Effect<ProviderSignInResult, ProviderSignInError>;
    readonly verifyExisting: (input: {
      readonly instanceId: ProviderInstanceId;
      readonly expectEmail: string;
    }) => Effect.Effect<ProviderSignInResult, ProviderSignInError>;
    /** `code` is the provider's one-time code or the redirect URL; it is never logged. */
    readonly respond: (input: {
      readonly authId: string;
      readonly code: string;
    }) => Effect.Effect<ProviderSignInResult, ProviderSignInError>;
    readonly status: (input: {
      readonly authId: string;
    }) => Effect.Effect<ProviderSignInResult, ProviderSignInError>;
    readonly cancel: (input: {
      readonly authId: string;
    }) => Effect.Effect<ProviderSignInResult, ProviderSignInError>;
  }
>()("t3/provider/ProviderSignIn") {}

const fail = (reason: ProviderSignInError["reason"], detail: string) =>
  new ProviderSignInError({ reason, detail });

const sameEmail = (left: string, right: string) =>
  left.trim().toLowerCase() === right.trim().toLowerCase();

const configHome = (instance: ProviderInstanceConfig | undefined) => {
  const config: unknown = instance?.config;
  const home =
    typeof config === "object" && config !== null && "homePath" in config
      ? config.homePath
      : undefined;
  return typeof home === "string" && home.trim().length > 0 ? home.trim() : null;
};

const configBinary = (instance: ProviderInstanceConfig | undefined) => {
  const config: unknown = instance?.config;
  const binary =
    typeof config === "object" && config !== null && "binaryPath" in config
      ? config.binaryPath
      : undefined;
  return typeof binary === "string" && binary.trim().length > 0 ? binary.trim() : undefined;
};

/** How a waiting sign-in is finished, read from what the provider asks of the person. */
const waitingOn = (
  interaction: ProviderAuthInteraction | null | undefined,
  authorizationUrl: string | null,
): Pick<ProviderSignInResult, "state" | "method" | "url" | "userCode"> => {
  switch (interaction?.type) {
    case "browser":
      return interaction.acceptsCallback === true
        ? { state: "waiting_for_code", method: "code", url: interaction.url, userCode: null }
        : { state: "waiting_for_browser", method: "browser", url: interaction.url, userCode: null };
    case "deviceCode":
      return {
        state: "waiting_for_browser",
        method: "deviceCode",
        url: interaction.url,
        userCode: interaction.userCode,
      };
    case "credentials":
      return { state: "waiting_for_code", method: "credentials", url: null, userCode: null };
    case "terminal":
      return { state: "waiting_in_terminal", method: "terminal", url: null, userCode: null };
    default:
      return {
        state: "waiting_for_browser",
        method: authorizationUrl === null ? null : "browser",
        url: authorizationUrl,
        userCode: null,
      };
  }
};

/**
 * How far a sign-in got. From `verifying` on, the provider may have written credentials, so a
 * flow that ends without its own result is settled from the account the instance then reports.
 */
export type SignInProgress = "running" | "verifying";

export type SignInEvent =
  | {
      readonly type: "state";
      readonly state: Pick<ProviderAuthState, "flowId" | "phase" | "message">;
    }
  /** Nothing settled the flow within its own timeout and the grace after it. */
  | { readonly type: "timeout" };

export type SignInStep =
  | { readonly type: "wait"; readonly progress: SignInProgress }
  /**
   * `confirmed`: the provider itself reported success. Otherwise the flow was lost and the
   * account decides; with `strict` only the expected account counts, and `lost` says why it
   * failed when the account does not confirm it.
   */
  | {
      readonly type: "read_account";
      readonly confirmed: boolean;
      readonly strict: boolean;
      readonly lost: string | null;
    }
  | {
      readonly type: "ended";
      readonly state: "failed" | "cancelled";
      readonly message: string | null;
    };

const RESTARTED = "The provider restarted or signed out before this sign-in finished. Start again.";
const REPLACED = "Another sign-in replaced this one before it finished. Start again.";
const NEVER_SETTLED = "The provider never finished this sign-in. Start again.";

/** A flow that ended without its own result: the account decides where it can. */
const lostStep = (progress: SignInProgress, expectsAccount: boolean, lost: string): SignInStep =>
  progress === "verifying"
    ? { type: "read_account", confirmed: false, strict: false, lost }
    : // Some providers write credentials before they report verifying. An expected account
      // was not signed in when the flow started, so finding it now means this flow signed it in.
      expectsAccount
      ? { type: "read_account", confirmed: false, strict: true, lost }
      : { type: "ended", state: "failed", message: lost };

/**
 * The next step of sign-in `authId` on one event. A state of another flow, or the idle state of
 * an instance the registry rebuilt, means this flow is gone from the provider.
 */
export const stepSignIn = (
  authId: string,
  progress: SignInProgress,
  expectsAccount: boolean,
  event: SignInEvent,
): SignInStep => {
  if (event.type === "timeout") return lostStep(progress, expectsAccount, NEVER_SETTLED);
  const { state } = event;
  if (state.flowId !== authId) {
    // A rebuilt instance starts idle; any other phase belongs to another flow or credential change.
    return lostStep(progress, expectsAccount, state.phase === "idle" ? RESTARTED : REPLACED);
  }
  switch (state.phase) {
    case "idle":
    case "starting":
    case "waiting":
      return { type: "wait", progress };
    case "verifying":
      return { type: "wait", progress: "verifying" };
    case "succeeded":
      return { type: "read_account", confirmed: true, strict: false, lost: null };
    case "failed":
      return { type: "ended", state: "failed", message: state.message };
    case "cancelled":
      return { type: "ended", state: "cancelled", message: state.message };
  }
};

/** What the account an instance reports after a sign-in makes of it. */
export const accountVerdict = (
  expectedEmail: string | null,
  account: { readonly email: string | undefined; readonly authenticated: boolean },
): ProviderSignInState => {
  if (account.email !== undefined) {
    return expectedEmail === null || sameEmail(account.email, expectedEmail)
      ? "signed_in"
      : "signed_in_as_other_account";
  }
  if (!account.authenticated) return "failed";
  return expectedEmail === null ? "signed_in" : "signed_in_account_unknown";
};

export const make = Effect.fn("ProviderSignIn.make")(function* (
  drivers: ReadonlyArray<SignInDriver>,
) {
  const providerAuth = yield* ProviderAuthService.ProviderAuthService;
  const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const settings = yield* ServerSettings.ServerSettingsService;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const scope = yield* Scope.Scope;
  const records = new Map<string, SignInRecord>();
  const starting = new Set<ProviderInstanceId>();
  let owners = 0;

  const readSettings = settings.getSettings.pipe(
    Effect.mapError(() => fail("unavailable", "Could not read this environment's settings.")),
  );

  const instanceEnabled = (instanceId: ProviderInstanceId) =>
    registry.getInstance(instanceId).pipe(Effect.map((instance) => instance?.enabled === true));

  /** The instance, waiting briefly for one its settings already name but the registry has not built. */
  const liveInstance = Effect.fn("ProviderSignIn.liveInstance")(function* (
    instanceId: ProviderInstanceId,
  ) {
    const now = yield* registry.getInstance(instanceId);
    if (now !== undefined) return now;
    const configured = (yield* readSettings).providerInstances[instanceId] !== undefined;
    const built = configured
      ? yield* registry.streamChanges.pipe(
          Stream.mapEffect(() => registry.getInstance(instanceId)),
          Stream.filter((instance): instance is ProviderInstance => instance !== undefined),
          Stream.runHead,
          Effect.timeoutOption(INSTANCE_WAIT),
          Effect.map(Option.flatten),
          Effect.map(Option.getOrUndefined),
        )
      : undefined;
    return (
      built ??
      (yield* registry.getInstance(instanceId)) ??
      (yield* fail(
        "not_found",
        configured
          ? `Provider instance ${instanceId} is configured but did not start. Check its settings.`
          : `There is no provider instance ${instanceId} on this environment. Add it with \`t3 providers add\`.`,
      ))
    );
  });

  const setEnabled = Effect.fn("ProviderSignIn.setEnabled")(function* (
    instanceId: ProviderInstanceId,
    enabled: boolean,
  ) {
    const current = (yield* readSettings).providerInstances[instanceId];
    if (current === undefined || (current.enabled ?? true) === enabled) return;
    yield* settings
      .updateProviderInstance({
        operation: "upsert",
        instanceId,
        instance: { ...current, enabled },
      })
      .pipe(
        Effect.mapError(() =>
          fail("unavailable", `Could not ${enabled ? "enable" : "disable"} ${instanceId}.`),
        ),
      );
  });

  /** The signed-in account, from the provider's own tooling or else its refreshed status. */
  const readAccountEmail = Effect.fn("ProviderSignIn.readAccountEmail")(function* (
    instanceId: ProviderInstanceId,
  ) {
    const instance = yield* registry.getInstance(instanceId);
    if (instance === undefined) return undefined;
    if (instance.auth?.accountEmail !== undefined) return yield* instance.auth.accountEmail;
    if (!instance.enabled) return undefined;
    return yield* instance.snapshot.refresh.pipe(
      Effect.map((provider) => provider.auth.email),
      Effect.timeoutOption(EMAIL_WAIT),
      Effect.map(Option.getOrUndefined),
    );
  });

  const base = (record: SignInRecord, enabled: boolean, message: string | null) => ({
    authId: record.authId,
    instanceId: record.instanceId,
    driver: record.driver,
    url: null,
    method: null,
    userCode: null,
    expiresAt: record.expiresAt,
    accountEmail: null,
    expectedEmail: record.expectedEmail,
    enabled,
    message,
  });

  const expired = (record: SignInRecord, now: number) =>
    record.expiresAt !== null && now >= Date.parse(record.expiresAt) - 1_000;

  /** The result for a flow of this sign-in that is still running. */
  const fromState = Effect.fn("ProviderSignIn.fromState")(function* (
    record: SignInRecord,
    state: ProviderAuthState,
  ) {
    const enabled = yield* instanceEnabled(record.instanceId);
    const result = (fields: Partial<ProviderSignInResult> & { state: ProviderSignInState }) => ({
      ...base(record, enabled, state.message),
      ...fields,
    });
    if (state.phase === "waiting")
      return result(waitingOn(state.interaction, state.authorizationUrl));
    return result({ state: record.progress === "verifying" ? "verifying" : "starting" });
  });

  /** Whether an instance that reports no email is signed in, from its refreshed status. */
  const readAuthenticated = Effect.fn("ProviderSignIn.readAuthenticated")(function* (
    instanceId: ProviderInstanceId,
  ) {
    const instance = yield* registry.getInstance(instanceId);
    if (instance === undefined || !instance.enabled) return false;
    return yield* instance.snapshot.refresh.pipe(
      Effect.map((provider) => provider.auth.status === "authenticated"),
      Effect.timeoutOption(EMAIL_WAIT),
      Effect.map(Option.getOrElse(() => false)),
      Effect.orElseSucceed(() => false),
    );
  });

  /** Settles the outcome from the watcher's last step, holding the instance to the expected account. */
  const finish = Effect.fn("ProviderSignIn.finish")(function* (
    record: SignInRecord,
    step: Exclude<SignInStep, { type: "wait" }>,
  ) {
    const settleOutcome = Effect.fnUntraced(function* () {
      if (step.type === "ended") {
        const now = yield* Clock.currentTimeMillis;
        return {
          ...base(record, yield* instanceEnabled(record.instanceId), step.message),
          state: step.state === "failed" && expired(record, now) ? "expired" : step.state,
        } satisfies ProviderSignInResult;
      }
      const accountEmail = yield* readAccountEmail(record.instanceId).pipe(
        Effect.orElseSucceed(() => undefined),
      );
      const verdict = accountVerdict(record.expectedEmail, {
        email: accountEmail,
        authenticated:
          step.confirmed ||
          accountEmail !== undefined ||
          (yield* readAuthenticated(record.instanceId)),
      });
      if (verdict === "failed" || (step.strict && verdict !== "signed_in")) {
        const now = yield* Clock.currentTimeMillis;
        return {
          ...base(
            record,
            yield* instanceEnabled(record.instanceId),
            step.lost ?? "The provider reports no signed-in account. Start again.",
          ),
          state: expired(record, now) ? "expired" : "failed",
        } satisfies ProviderSignInResult;
      }
      const isDefault = record.instanceId === defaultInstanceIdForDriver(record.driver);
      const change =
        verdict === "signed_in"
          ? setEnabled(record.instanceId, true)
          : isDefault
            ? Effect.void
            : setEnabled(record.instanceId, false);
      const changeFailure = yield* change.pipe(
        Effect.as(undefined),
        Effect.catch((error) => Effect.succeed(error.detail)),
      );
      const message =
        verdict === "signed_in_as_other_account"
          ? `Signed in as ${accountEmail}, but this instance's home is named for ${record.expectedEmail}. The instance stays disabled; sign in again with ${record.expectedEmail}, or add an instance for ${accountEmail}.`
          : verdict === "signed_in_account_unknown"
            ? `Signed in, but the provider did not report which account, so it cannot be checked against ${record.expectedEmail}. The instance stays disabled.`
            : "Signed in.";
      return {
        ...base(record, verdict === "signed_in" && changeFailure === undefined, message),
        state: verdict,
        accountEmail: accountEmail ?? null,
        enabled:
          changeFailure === undefined
            ? verdict === "signed_in" || (isDefault && (yield* instanceEnabled(record.instanceId)))
            : yield* instanceEnabled(record.instanceId),
        message: changeFailure === undefined ? message : `${message} ${changeFailure}`,
      } satisfies ProviderSignInResult;
    });
    const outcome = yield* settleOutcome();
    record.finishedAt = yield* Clock.currentTimeMillis;
    yield* Deferred.succeed(record.outcome, outcome);
  });

  /** The step a state leads to, keeping how far the flow got on the record. */
  const advance = (record: SignInRecord, event: SignInEvent) => {
    const step = stepSignIn(record.authId, record.progress, record.expectedEmail !== null, event);
    if (step.type === "wait") record.progress = step.progress;
    return step;
  };

  /** Follows the flow to its end, however the caller fares, and records the outcome. */
  const watch = Effect.fn("ProviderSignIn.watch")(function* (record: SignInRecord) {
    const now = yield* Clock.currentTimeMillis;
    const left = record.expiresAt === null ? 0 : Math.max(0, Date.parse(record.expiresAt) - now);
    const gone: SignInEvent = {
      type: "state",
      state: { flowId: null, phase: "idle", message: null },
    };
    yield* providerAuth.subscribe({ instanceId: record.instanceId }, record.owner).pipe(
      Stream.map((state) => advance(record, { type: "state", state })),
      Stream.filter((step) => step.type !== "wait"),
      Stream.runHead,
      // A subscription that ends or fails has lost the instance, as a rebuild does.
      Effect.map(Option.getOrElse(() => advance(record, gone))),
      Effect.orElseSucceed(() => advance(record, gone)),
      // The flow's own timeout ends it first; this only bounds a provider that never settles it.
      Effect.timeoutOption(Duration.sum(Duration.millis(left), Duration.minutes(2))),
      Effect.map(Option.getOrElse(() => advance(record, { type: "timeout" }))),
      Effect.flatMap((step) => (step.type === "wait" ? Effect.void : finish(record, step))),
      Effect.forkIn(scope),
    );
  });

  const outcomeOf = (record: SignInRecord) =>
    Deferred.poll(record.outcome).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.succeed<ProviderSignInResult | undefined>(undefined),
          onSome: (outcome) => outcome,
        }),
      ),
    );

  const recordOf = Effect.fn("ProviderSignIn.recordOf")(function* (authId: string) {
    const record = records.get(authId);
    if (record === undefined) {
      return yield* fail(
        "not_found",
        `There is no sign-in ${authId} on this environment. It finished over an hour ago, the server restarted, or it was started elsewhere. Start a new one.`,
      );
    }
    return record;
  });

  /**
   * The result for a state read outside the watcher. A state that ends the flow is the watcher's
   * to settle, so this answers with its outcome, or with verifying while it reads the account.
   */
  const resultOf = Effect.fn("ProviderSignIn.resultOf")(function* (
    record: SignInRecord,
    state: ProviderAuthState,
  ) {
    const step = stepSignIn(record.authId, record.progress, record.expectedEmail !== null, {
      type: "state",
      state,
    });
    if (step.type === "wait") return yield* fromState(record, state);
    const settled = yield* Deferred.await(record.outcome).pipe(Effect.timeoutOption(RESULT_WAIT));
    if (Option.isSome(settled)) return settled.value;
    return {
      ...base(record, yield* instanceEnabled(record.instanceId), "Checking the sign-in."),
      state: "verifying",
    } satisfies ProviderSignInResult;
  });

  const current = Effect.fn("ProviderSignIn.current")(function* (record: SignInRecord) {
    const done = yield* outcomeOf(record);
    if (done !== undefined) return done;
    const state = yield* providerAuth
      .subscribe({ instanceId: record.instanceId }, record.owner)
      .pipe(
        Stream.runHead,
        Effect.map(Option.getOrUndefined),
        Effect.orElseSucceed(() => undefined),
      );
    if (state === undefined) {
      return yield* fail(
        "unavailable",
        `Provider instance ${record.instanceId} is no longer available.`,
      );
    }
    return yield* resultOf(record, state);
  });

  const prune = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    for (const [authId, record] of records) {
      if (
        record.finishedAt !== undefined &&
        now - record.finishedAt > Duration.toMillis(KEEP_FINISHED)
      ) {
        records.delete(authId);
      }
    }
  });

  const setupFailure = (error: ProviderSetupError) =>
    error.detail === "Provider setup is already in progress."
      ? fail(
          "conflict",
          `Another client is signing in to ${error.instanceId}. Finish or cancel that sign-in first.`,
        )
      : fail("unavailable", error.detail);

  const add: ProviderSignIn["Service"]["add"] = Effect.fn("ProviderSignIn.add")(function* (input) {
    const driver = drivers.find((candidate) => candidate.driverKind === input.driver);
    if (driver === undefined) {
      return yield* fail(
        "invalid_request",
        `Unknown driver ${input.driver}. Known: ${drivers.map((known) => known.driverKind).join(", ")}.`,
      );
    }
    const home = input.home ?? null;
    if (home !== null) {
      if (!acceptsProviderHome(driver)) {
        return yield* fail(
          "invalid_request",
          `The ${input.driver} driver keeps no home of its own per instance. Leave out --home.`,
        );
      }
      if (!path.isAbsolute(home)) {
        return yield* fail("invalid_request", `--home must be an absolute path, not ${home}.`);
      }
    }
    const defaultId = defaultInstanceIdForDriver(input.driver);
    if (driver.metadata.supportsMultipleInstances === false && input.instanceId !== defaultId) {
      return yield* fail(
        "invalid_request",
        `The ${input.driver} driver runs one instance per environment, ${defaultId}.`,
      );
    }

    const existingCheck = Effect.fn("ProviderSignIn.existingCheck")(function* () {
      const instances = (yield* readSettings).providerInstances;
      const existing = instances[input.instanceId];
      if (existing !== undefined) {
        if (existing.driver !== input.driver) {
          return yield* fail(
            "conflict",
            `Instance ${input.instanceId} already exists for the ${existing.driver} driver.`,
          );
        }
        const existingHome = configHome(existing);
        if (existingHome !== home) {
          return yield* fail(
            "conflict",
            `Instance ${input.instanceId} already exists with ${existingHome === null ? "the default home" : `home ${existingHome}`}, which may hold another account. Pick another instance id, or remove that one first.`,
          );
        }
        return { exists: true as const, enabled: existing.enabled ?? true };
      }
      if (home !== null) {
        const resolved = path.resolve(home);
        for (const [id, other] of Object.entries(instances)) {
          const otherHome = configHome(other);
          if (
            other.driver === input.driver &&
            otherHome !== null &&
            path.resolve(otherHome) === resolved
          ) {
            return yield* fail("conflict", `Instance ${id} already uses home ${home}.`);
          }
        }
      }
      return { exists: false as const, instances };
    });

    const makeHome =
      home === null
        ? Effect.void
        : fileSystem
            .makeDirectory(home, { recursive: true, mode: 0o700 })
            .pipe(
              Effect.mapError(() =>
                fail("unavailable", `Could not create the home directory ${home}.`),
              ),
            );

    const checked = yield* existingCheck();
    yield* makeHome;
    if (checked.exists) {
      return {
        instanceId: input.instanceId,
        driver: input.driver,
        homePath: home,
        created: false,
        enabled: checked.enabled,
      };
    }
    // The new instance runs the same binary and has the same usage access as the driver's default.
    const template = checked.instances[defaultId];
    const binaryPath = configBinary(template);
    const instance: ProviderInstanceConfig = {
      driver: input.driver,
      ...(input.displayName === undefined ? {} : { displayName: input.displayName }),
      ...(input.seatGroup === undefined ? {} : { seatGroup: input.seatGroup }),
      // Enabled once a sign-in confirms its account, so no unsigned instance takes work.
      enabled: false,
      ...(template?.usageAccess === undefined ? {} : { usageAccess: template.usageAccess }),
      config: {
        ...(binaryPath === undefined ? {} : { binaryPath }),
        ...(home === null ? {} : { homePath: home }),
      },
    };
    const created = yield* settings
      .updateProviderInstance({ operation: "create", instanceId: input.instanceId, instance })
      .pipe(
        Effect.as(true),
        // Another call created it meanwhile; the check below says whether it is this one.
        Effect.catchIf(
          (error) => error.providerInstanceId === input.instanceId,
          () => Effect.succeed(false),
        ),
        Effect.mapError(() => fail("unavailable", `Could not save instance ${input.instanceId}.`)),
      );
    if (!created) {
      const again = yield* existingCheck();
      return {
        instanceId: input.instanceId,
        driver: input.driver,
        homePath: home,
        created: false,
        enabled: again.exists ? again.enabled : false,
      };
    }
    return {
      instanceId: input.instanceId,
      driver: input.driver,
      homePath: home,
      created: true,
      enabled: false,
    };
  });

  const startOrVerify = Effect.fn("ProviderSignIn.startOrVerify")(
    function* (
      input: {
        readonly instanceId: ProviderInstanceId;
        readonly expectEmail?: string;
        readonly methodId?: string;
      },
      existingOnly: boolean,
    ) {
      yield* prune;
      const instance = yield* liveInstance(input.instanceId);
      if (instance.auth === undefined) {
        return yield* fail(
          "invalid_request",
          `The ${instance.driverKind} provider does not support sign-in through T3 Code.`,
        );
      }
      for (const record of records.values()) {
        if (record.instanceId !== input.instanceId || record.finishedAt !== undefined) continue;
        return yield* fail(
          "conflict",
          `Sign-in ${record.authId} is already running on ${input.instanceId}. Respond to it, or cancel it first.`,
        );
      }
      const ownerNumber = ++owners;
      const owner = `t3-provider-sign-in:${ownerNumber}`;
      if (input.expectEmail !== undefined) {
        const existing = yield* readAccountEmail(input.instanceId).pipe(
          Effect.orElseSucceed(() => undefined),
        );
        if (existing !== undefined && sameEmail(existing, input.expectEmail)) {
          if (instance.auth.isChangingCredentials && (yield* instance.auth.isChangingCredentials)) {
            return yield* fail("conflict", "This provider's credentials are changing.");
          }
          const record: SignInRecord = {
            authId: `already-signed-in:${ownerNumber}`,
            instanceId: input.instanceId,
            driver: instance.driverKind,
            owner,
            expectedEmail: input.expectEmail,
            expiresAt: null,
            codeSent: false,
            progress: "running",
            finishedAt: yield* Clock.currentTimeMillis,
            outcome: yield* Deferred.make<ProviderSignInResult>(),
          };
          yield* setEnabled(input.instanceId, true);
          const result = {
            ...base(record, true, `Already signed in as ${existing}.`),
            state: "signed_in",
            accountEmail: existing,
          } satisfies ProviderSignInResult;
          yield* Deferred.succeed(record.outcome, result);
          records.set(record.authId, record);
          return result;
        }
        if (existingOnly) {
          return yield* fail(
            existing === undefined ? "unavailable" : "conflict",
            existing === undefined
              ? "The provider could not verify an existing signed-in account."
              : "The signed-in account differs from the expected account.",
          );
        }
      }
      const started = yield* providerAuth
        .start(
          {
            instanceId: input.instanceId,
            ...(input.methodId === undefined ? {} : { methodId: input.methodId }),
            // The person signing in is not at this machine, so no localhost callback can reach it.
            callbackMode: "client",
          },
          owner,
        )
        .pipe(Effect.mapError(setupFailure));
      if (started.flowId === null) {
        return yield* fail(
          "unavailable",
          started.message ?? "The provider did not start a sign-in.",
        );
      }
      const record: SignInRecord = {
        authId: started.flowId,
        instanceId: input.instanceId,
        driver: instance.driverKind,
        owner,
        expectedEmail: input.expectEmail ?? null,
        expiresAt: started.expiresAt,
        codeSent: false,
        progress: "running",
        finishedAt: undefined,
        outcome: yield* Deferred.make<ProviderSignInResult>(),
      };
      records.set(record.authId, record);
      yield* watch(record);
      const shown = yield* providerAuth.subscribe({ instanceId: input.instanceId }, owner).pipe(
        Stream.filter((state) => state.flowId !== record.authId || state.phase !== "starting"),
        Stream.runHead,
        Effect.timeoutOption(LINK_WAIT),
        Effect.map(Option.flatten),
        Effect.orElseSucceed(() => Option.none<ProviderAuthState>()),
      );
      if (Option.isNone(shown)) {
        yield* providerAuth
          .cancel({ instanceId: input.instanceId, flowId: record.authId }, owner)
          .pipe(Effect.ignore);
        return yield* fail(
          "unavailable",
          `The provider showed no sign-in link within ${Duration.format(LINK_WAIT)}, so the sign-in was cancelled.`,
        );
      }
      return yield* resultOf(record, shown.value);
    },
    (effect, { instanceId }) =>
      Effect.acquireUseRelease(
        Effect.gen(function* () {
          if (starting.has(instanceId)) {
            return yield* fail("conflict", `Sign-in is already starting on ${instanceId}.`);
          }
          starting.add(instanceId);
        }),
        () => effect,
        () => Effect.sync(() => starting.delete(instanceId)).pipe(Effect.asVoid),
      ),
  );

  const start: ProviderSignIn["Service"]["start"] = (input) => startOrVerify(input, false);
  const verifyExisting: ProviderSignIn["Service"]["verifyExisting"] = (input) =>
    startOrVerify(input, true);

  const respond: ProviderSignIn["Service"]["respond"] = Effect.fnUntraced(function* (input) {
    const record = yield* recordOf(input.authId);
    const done = yield* outcomeOf(record);
    if (done !== undefined) {
      const finished = done;
      return yield* fail(
        "conflict",
        `Sign-in ${record.authId} already finished (${finished.state}). Start a new one to sign in again.`,
      );
    }
    if (expired(record, yield* Clock.currentTimeMillis)) {
      return yield* fail(
        "invalid_request",
        `Sign-in ${record.authId} expired at ${record.expiresAt}. Start a new one.`,
      );
    }
    const code = input.code.trim();
    if (code.length === 0 || code.length > MAX_CODE_LENGTH) {
      return yield* fail(
        "invalid_request",
        code.length === 0
          ? "The code is empty. Pass the code the sign-in page shows."
          : "That is too long for a sign-in code or redirect URL.",
      );
    }
    if (record.codeSent) {
      return yield* fail(
        "conflict",
        `A code was already sent to sign-in ${record.authId}. Check its status, or start a new one.`,
      );
    }
    const state = yield* providerAuth
      .subscribe({ instanceId: record.instanceId }, record.owner)
      .pipe(Stream.runHead, Effect.map(Option.getOrUndefined), Effect.mapError(setupFailure));
    const interaction = state?.flowId === record.authId ? state.interaction : undefined;
    const target = { instanceId: record.instanceId, flowId: record.authId };
    let send: Effect.Effect<unknown, ProviderSetupError>;
    if (interaction?.type === "browser" && interaction.acceptsCallback === true) {
      send = providerAuth.complete({ ...target, callbackUrl: code }, record.owner);
    } else if (interaction?.type === "credentials" && interaction.fields.length === 1) {
      send = providerAuth.respond(
        {
          ...target,
          interactionId: interaction.id,
          response: { type: "credentials", values: { [interaction.fields[0]!.name]: code } },
        },
        record.owner,
      );
    } else if (interaction?.type === "credentials") {
      return yield* fail(
        "invalid_request",
        `This sign-in asks for ${interaction.fields.map((field) => field.name).join(", ")}; finish it in T3 Code's settings.`,
      );
    } else {
      return yield* fail(
        "invalid_request",
        state?.phase === "verifying"
          ? `Sign-in ${record.authId} is already checking a code. Check its status.`
          : `Sign-in ${record.authId} takes no code: finish it on its page, then check its status.`,
      );
    }
    record.codeSent = true;
    yield* send.pipe(
      Effect.mapError((error) => {
        record.codeSent = false;
        return fail("invalid_request", error.detail);
      }),
    );
    const finished = yield* Deferred.await(record.outcome).pipe(Effect.timeoutOption(RESULT_WAIT));
    return Option.isSome(finished) ? finished.value : yield* current(record);
  });

  const status: ProviderSignIn["Service"]["status"] = Effect.fn("ProviderSignIn.status")(
    function* (input) {
      return yield* current(yield* recordOf(input.authId));
    },
  );

  const cancel: ProviderSignIn["Service"]["cancel"] = Effect.fn("ProviderSignIn.cancel")(
    function* (input) {
      const record = yield* recordOf(input.authId);
      const done = yield* outcomeOf(record);
      if (done !== undefined) return done;
      yield* providerAuth
        .cancel({ instanceId: record.instanceId, flowId: record.authId }, record.owner)
        .pipe(
          // A flow that ended while this was sent has its outcome on the way.
          Effect.catch(() => Effect.void),
        );
      const finished = yield* Deferred.await(record.outcome).pipe(
        Effect.timeoutOption(CANCEL_WAIT),
      );
      return Option.isSome(finished) ? finished.value : yield* current(record);
    },
  );

  return ProviderSignIn.of({ add, start, verifyExisting, respond, status, cancel });
});

export const layer = Layer.effect(ProviderSignIn, make(BUILT_IN_DRIVERS));
