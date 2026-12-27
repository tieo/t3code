/**
 * Whether a provider failure is the seat's fault, not the request's: the instance is gone or
 * disabled, or its account is signed out, unpaid, unverified or barred. Patterns stay specific:
 * a false reading moves a healthy thread off its seat.
 */

type SeatRules =
  | { readonly patterns: ReadonlyArray<RegExp> }
  /** No text known to name the seat; only the common rules apply. */
  | { readonly commonOnly: string };

/** T3's own refusals and the texts every provider's CLI shares. */
const COMMON_SEAT_PATTERNS: ReadonlyArray<RegExp> = [
  // ProviderAdapterRegistryLookupError: the instance was removed from the settings.
  /\bNo orchestration provider adapter is registered for\b/iu,
  /\bProvider instance \S+ is disabled\b/iu,
  /\bProvider instance not found\b/iu,
  /\bnot logged in\b/iu,
  /\bPlease run \/login\b/iu,
  /\b(?:invalid|incorrect|expired|revoked) (?:API key|authentication credentials|credentials)\b/iu,
  /\bIncorrect API key provided\b/iu,
  /\bCredentials expired\b/iu,
  /\bFailed to authenticate\b/iu,
  /\bpayment is past due\b/iu,
  /\bcredit balance is too low\b/iu,
  /\bidentity verification (?:is )?required\b/iu,
  /\b(?:organization|account|workspace) (?:has been |is )?(?:suspended|deactivated|disabled)\b/iu,
  // T3's own sign-in refusals.
  /\bconnection expired or was disconnected\b/iu,
  /\bSign in to \S+(?: \S+)? in Settings\b/iu,
];

const SEAT_RULES: Readonly<Record<string, SeatRules>> = {
  claudeAgent: {
    patterns: [
      // The CLI's billing refusal and its verification and organization gates.
      /\bcan[’']t use your Claude subscription\b/iu,
      /\bOAuth authentication is currently not allowed for this organization\b/iu,
      /\bClaude could not authenticate\. Sign in to Claude Code\b/u,
    ],
  },
  codex: {
    patterns: [
      /\bYour access token could not be refreshed\b/iu,
      /\bplease (?:log out and )?sign in again\b/iu,
      /\bworkspace (?:has been )?deactivated\b/iu,
    ],
  },
  cursor: { patterns: [/\bCursor SDK authentication failed\b/iu] },
  antigravity: {
    patterns: [
      /\bSUBSCRIPTION_REQUIRED\b/u,
      /\beligible Antigravity subscription\b/iu,
      /\bAntigravity rejected the configured credentials\b/iu,
    ],
  },
  // Grok Build and the other registry agents report their refused sign-in through ACP.
  acpRegistry: {
    patterns: [/\bsign-in expired or was rejected\b/iu, /\bauthentication required\b/iu],
  },
  opencode: {
    commonOnly: "OpenCode relays the upstream provider's text; the common API-key rules read it.",
  },
  githubCopilot: { commonOnly: "No seat-specific failure text of GitHub Copilot is known." },
  pi: { commonOnly: "No seat-specific failure text of Pi is known." },
  kiro: { commonOnly: "No seat-specific failure text of Kiro is known beyond `not logged in`." },
  muse: { commonOnly: "No seat-specific failure text of Muse is known." },
  fx: {
    commonOnly: "fx failures name credits (a usage limit) or a login; only the login is common.",
  },
};

/** Drivers with their own rules; the rest rely on the common ones. */
export const SEAT_FAILURE_DRIVERS = Object.keys(SEAT_RULES);

/** Why a driver has no rules of its own, for the drivers that have none. */
export function seatFailureCommonOnlyReason(driver: string): string | undefined {
  const rules = SEAT_RULES[driver];
  return rules !== undefined && "commonOnly" in rules ? rules.commonOnly : undefined;
}

export function isSeatFailure(input: {
  readonly message?: string | null | undefined;
  readonly driver?: string | undefined;
}): boolean {
  const message = (input.message ?? "").trim();
  if (message === "") return false;
  if (COMMON_SEAT_PATTERNS.some((pattern) => pattern.test(message))) return true;
  // Without a driver every driver's rules apply: their texts do not overlap with other failures.
  const rules = input.driver === undefined ? Object.values(SEAT_RULES) : [SEAT_RULES[input.driver]];
  return rules.some(
    (entry) =>
      entry !== undefined && "patterns" in entry && entry.patterns.some((p) => p.test(message)),
  );
}

/** Codes a provider gives when the account, not the request, must act (Google's verification). */
const SEAT_FAILURE_CODES: ReadonlySet<string> = new Set(["VALIDATION_REQUIRED"]);

export function isSeatFailureCode(code: string | null | undefined): boolean {
  return code != null && SEAT_FAILURE_CODES.has(code);
}

/**
 * Whether a stored failure stopped its seat. Permission failures stored before their code was
 * read as the seat's count too; the projection's seat-failure SQL and its index spell the same.
 */
export function isStoredSeatFailure(
  failure: { readonly class: string; readonly code?: string | null } | null | undefined,
): boolean {
  return (
    failure != null &&
    (failure.class === "seat_unavailable" ||
      (failure.class === "permission_error" && isSeatFailureCode(failure.code)))
  );
}
