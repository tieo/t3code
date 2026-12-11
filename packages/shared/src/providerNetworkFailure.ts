/**
 * Whether a provider failure is a connectivity failure on this machine's side: the request never
 * got an answer. A provider that answered (any HTTP status, an auth or limit error) is not one,
 * so a retry after the connection returns cannot help it and must not be automatic.
 */

const NETWORK_ERROR_CODES =
  /\b(?:EAI_AGAIN|ENOTFOUND|EAI_NONAME|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ENETDOWN|ECONNABORTED)\b/u;

const NETWORK_MESSAGES: ReadonlyArray<RegExp> = [
  // Claude Code: "API Error: Can't reach the API server — check your internet or DNS (EAI_AGAIN)"
  /\bCan't reach the API server\b/iu,
  // Claude Code: "API Error: Connection refused — a firewall or proxy may be blocking it (ECONNREFUSED)"
  /\bConnection refused\b/iu,
  // Anthropic and OpenAI SDK APIConnectionError, and Claude Code's connect failure.
  /^(?:API Error:\s*)?Connection error\.?$/iu,
  /\bUnable to connect\. Is the computer able to access the url\b/iu,
  // undici and node fetch.
  /^(?:TypeError:\s*)?fetch failed$/iu,
  /\bgetaddrinfo\b/iu,
  /\bsocket hang up\b/iu,
  /\bnetwork (?:is unreachable|error)\b/iu,
  /\bCould not resolve host\b/iu,
  // Codex: responseStreamConnectionFailed and httpConnectionFailed.
  /\bConnection failed: error sending request\b/iu,
  /^stream disconnected before completion: error sending request\b/iu,
];

/** An answer from the provider: the connection worked, so the failure is not a network one. */
const PROVIDER_ANSWERED =
  /\b(?:HTTP\s*)?(?:4\d\d|5\d\d)\b(?=\s*(?:[:\-—·\]]|\b(?:Bad|Unauthorized|Forbidden|Not Found|Too Many|Internal|Service|Gateway|Overloaded)))|\b(?:usage limit|rate limit|unauthorized|authentication|invalid api key|not logged in|permission denied|forbidden|overloaded)\b/iu;

export function isNetworkFailure(input: {
  readonly message?: string | null | undefined;
  readonly code?: string | null | undefined;
}): boolean {
  const message = (input.message ?? "").trim();
  const code = (input.code ?? "").trim();
  if (message === "" && code === "") return false;
  if (PROVIDER_ANSWERED.test(message) || /^api_error_(?:4|5)\d\d$/u.test(code)) return false;
  return (
    NETWORK_ERROR_CODES.test(code) ||
    NETWORK_ERROR_CODES.test(message) ||
    NETWORK_MESSAGES.some((pattern) => pattern.test(message))
  );
}
