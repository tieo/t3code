export const PROBE_EXIT_CODES = {
  connect: 2,
  auth: 3,
  create: 4,
  "turn start": 5,
  reply: 6,
  cleanup: 7,
} as const;
/** The provider refused the turn for its usage limit: T3 itself answered. */
export const EXIT_USAGE_LIMIT = 10;

export const PROBE_DESCRIPTION = `Prove a running server serves clients: sign in with a probe token, run one turn in a hidden project and delete it. Exits 0 when it works, ${EXIT_USAGE_LIMIT} when the provider is at its usage limit, else the failed step's code: ${Object.entries(
  PROBE_EXIT_CODES,
)
  .map(([step, code]) => `${code} ${step}`)
  .join(", ")}.`;
