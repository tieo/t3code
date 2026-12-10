import type { ScopedThreadRef } from "@t3tools/contracts";

/** A session the reply can be written to with @. */
export interface ZenTarget {
  readonly ref: ScopedThreadRef;
  readonly title: string;
  readonly project: string | null;
  /** The state as its source words it; null when the thread has no run. */
  readonly state: string | null;
}

const MAX_MATCHES = 8;

/** Sessions whose project or title contains every word of the query, titles starting with it first. */
export function zenTargetMatches(
  targets: ReadonlyArray<ZenTarget>,
  query: string,
): ReadonlyArray<ZenTarget> {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const scored: Array<{ target: ZenTarget; rank: number }> = [];
  for (const target of targets) {
    const haystack = `${target.project ?? ""} ${target.title}`.toLowerCase();
    if (!words.every((word) => haystack.includes(word))) continue;
    const first = words[0];
    scored.push({
      target,
      rank: first !== undefined && target.title.toLowerCase().startsWith(first) ? 0 : 1,
    });
  }
  return scored
    .toSorted((left, right) => left.rank - right.rank)
    .slice(0, MAX_MATCHES)
    .map((entry) => entry.target);
}
