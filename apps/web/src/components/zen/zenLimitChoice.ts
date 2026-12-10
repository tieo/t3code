export interface ZenLimitInstance {
  readonly environmentId: string;
  readonly instanceId: string;
  readonly label: string;
  /** Null when the instance has room now; otherwise when its limit resets. */
  readonly resetAt: string | null;
}

export interface ZenLimitOptions {
  /** The seat to run on now, when one has room. */
  readonly runNow: ZenLimitInstance | null;
  /** The first reset to wait for; null when no seat is limited. */
  readonly waitUntil: string | null;
}

/**
 * What a limited thread may be offered. A thread runs only on the provider instances of the
 * environment it lives in: a laptop thread is offered the laptop's seats and never another
 * machine's, whatever the global list holds. The caller passes every instance it knows; this
 * keeps the thread's own.
 */
export function zenLimitOptions(input: {
  readonly threadEnvironmentId: string;
  readonly instances: ReadonlyArray<ZenLimitInstance>;
}): ZenLimitOptions {
  const own = input.instances.filter(
    (instance) => instance.environmentId === input.threadEnvironmentId,
  );
  const resets = own.flatMap((instance) => (instance.resetAt === null ? [] : [instance.resetAt]));
  return {
    runNow: own.find((instance) => instance.resetAt === null) ?? null,
    waitUntil: resets.toSorted().at(0) ?? null,
  };
}
