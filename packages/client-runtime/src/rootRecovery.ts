export const ROOT_AUTO_RECOVERY_LIMIT = 2;
export const ROOT_AUTO_RECOVERY_WINDOW_MS = 30_000;

export type RootRecoveryDecision =
  | { readonly action: "auto-recover"; readonly attempt: number }
  | { readonly action: "fallback"; readonly attempt: number };

export interface RootRecoveryBudget {
  readonly recordFailure: (at?: number) => RootRecoveryDecision;
  readonly reset: () => void;
}

export interface RootRecoveryBudgetOptions {
  readonly limit?: number;
  readonly windowMs?: number;
  readonly now?: () => number;
}

/**
 * Bounds automatic root remounts so a transient render or startup failure recovers on its own
 * while a deterministic crash stops remounting and shows the manual reload screen.
 */
export function createRootRecoveryBudget(
  options: RootRecoveryBudgetOptions = {},
): RootRecoveryBudget {
  const limit = Math.max(0, options.limit ?? ROOT_AUTO_RECOVERY_LIMIT);
  const windowMs = Math.max(0, options.windowMs ?? ROOT_AUTO_RECOVERY_WINDOW_MS);
  const now = options.now ?? Date.now;
  const failures: Array<number> = [];

  return {
    recordFailure(at = now()) {
      const cutoff = at - windowMs;
      while (failures.length > 0 && failures[0]! < cutoff) {
        failures.shift();
      }
      failures.push(at);
      const attempt = failures.length;
      return attempt <= limit
        ? { action: "auto-recover", attempt }
        : { action: "fallback", attempt };
    },
    reset() {
      failures.length = 0;
    },
  };
}

const SUMMARY_MAX_CHARS = 240;

/** Extracts a single-line preview of an unknown error without throwing. */
export function formatRootFailureSummary(error: unknown): string {
  let raw: string;
  try {
    if (error instanceof Error) {
      raw = error.message ? `${error.name}: ${error.message}` : error.name;
    } else if (typeof error === "string") {
      raw = error;
    } else {
      raw = String(error);
    }
  } catch {
    raw = "Unknown application error";
  }
  const firstLine = raw.split(/\r?\n/, 1)[0]?.trim() ?? "";
  const normalized = firstLine === "" ? "Unknown application error" : firstLine;
  return normalized.length <= SUMMARY_MAX_CHARS
    ? normalized
    : `${normalized.slice(0, SUMMARY_MAX_CHARS - 1)}…`;
}
