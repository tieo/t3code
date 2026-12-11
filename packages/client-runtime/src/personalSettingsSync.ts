/**
 * What a client does with the person's synced settings, per key. The environment holds the shared
 * value and a clock; the client keeps the value each key had when it last agreed with the
 * environment (its baseline), so an edit is a local value that differs from it.
 *
 * A key edited here is pushed and wins: the environment stamps the push when it lands, so the later
 * write wins whether the other machine edited first or the edit was made offline. A key only the
 * environment changed is applied here. The first sync of a key takes the environment's value, and
 * offers the local one only when the environment has none and it is not the default.
 */

export interface PersonalSettingsSyncPlan {
  /** Values to write into this client. */
  readonly apply: Readonly<Record<string, unknown>>;
  /** Values to send to the environment. */
  readonly push: Readonly<Record<string, unknown>>;
  /** The baseline to keep afterwards. */
  readonly baseline: Readonly<Record<string, unknown>>;
}

const personalValuesEqual = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, index) => personalValuesEqual(item, b[index]));
  }
  const aRecord = a as Record<string, unknown>;
  const bRecord = b as Record<string, unknown>;
  const aKeys = Object.keys(aRecord).filter((key) => aRecord[key] !== undefined);
  const bKeys = Object.keys(bRecord).filter((key) => bRecord[key] !== undefined);
  return (
    aKeys.length === bKeys.length &&
    aKeys.every((key) => personalValuesEqual(aRecord[key], bRecord[key]))
  );
};

export function planPersonalSettingsSync(input: {
  readonly keys: ReadonlyArray<string>;
  /** What this client holds now; a key it cannot read is absent. */
  readonly local: Readonly<Record<string, unknown>>;
  /** What the environment holds now, values only. */
  readonly remote: Readonly<Record<string, unknown>>;
  readonly baseline: Readonly<Record<string, unknown>>;
  /** What a key has before anyone sets it, so an untouched key is never offered. */
  readonly defaults: Readonly<Record<string, unknown>>;
}): PersonalSettingsSyncPlan {
  const apply: Record<string, unknown> = {};
  const push: Record<string, unknown> = {};
  const baseline: Record<string, unknown> = { ...input.baseline };
  for (const key of input.keys) {
    if (!Object.hasOwn(input.local, key)) continue;
    const local = input.local[key];
    const hasRemote = Object.hasOwn(input.remote, key);
    const remote = input.remote[key];
    if (!Object.hasOwn(input.baseline, key)) {
      if (hasRemote) {
        if (!personalValuesEqual(local, remote)) apply[key] = remote;
        else baseline[key] = remote;
      } else if (!personalValuesEqual(local, input.defaults[key])) {
        push[key] = local;
        baseline[key] = local;
      } else {
        baseline[key] = local;
      }
      continue;
    }
    const known = input.baseline[key];
    if (!personalValuesEqual(local, known)) {
      push[key] = local;
      baseline[key] = local;
    } else if (hasRemote && !personalValuesEqual(remote, known)) {
      apply[key] = remote;
    }
  }
  return { apply, push, baseline };
}
