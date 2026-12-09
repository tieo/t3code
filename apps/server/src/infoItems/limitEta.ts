import type { ServerProvider } from "@t3tools/contracts";

/** A provider whose usage is spent, and when its last spent window resets. */
export interface SpentLimit {
  readonly instanceId: string;
  readonly name: string;
  readonly resetAt: string;
}

/**
 * The providers whose readings show a usage window spent and a reset still ahead. A seat with
 * several spent windows is usable again only once the last of them resets.
 */
export function spentLimits(
  providers: ReadonlyArray<ServerProvider>,
  nowMs: number,
): Array<SpentLimit> {
  const spent: Array<SpentLimit> = [];
  for (const provider of providers) {
    const limits = provider.usageLimits;
    if (limits === undefined || limits.unavailable !== undefined) continue;
    let resetAt: string | undefined;
    for (const window of limits.windows) {
      if (window.usedPercent < 100 || window.resetsAt === undefined) continue;
      const resetMs = Date.parse(window.resetsAt);
      if (!(resetMs > nowMs)) continue;
      if (resetAt === undefined || resetMs > Date.parse(resetAt)) resetAt = window.resetsAt;
    }
    if (resetAt !== undefined) {
      spent.push({
        instanceId: provider.instanceId,
        name: provider.displayName ?? provider.instanceId,
        resetAt,
      });
    }
  }
  return spent;
}

export const limitKey = (instanceId: string) => `limit:${instanceId}`;

/**
 * The reset time T3 knows for a `limit:<provider>` key, naming a provider instance or its driver.
 * Undefined when the key names no limit or no reading shows one spent.
 */
export function limitResetFor(
  key: string | undefined,
  providers: ReadonlyArray<ServerProvider>,
  nowMs: number,
): string | undefined {
  if (key === undefined || !key.startsWith("limit:")) return undefined;
  const named = key.slice("limit:".length).toLowerCase();
  const matching = providers.filter(
    (provider) =>
      provider.instanceId.toLowerCase() === named || provider.driver.toLowerCase() === named,
  );
  const resets = spentLimits(matching, nowMs).map((limit) => limit.resetAt);
  return resets.sort().at(0);
}
