import type { EnvironmentSpeechInstallFailure } from "@t3tools/contracts/speech";

const NO_SPACE = /ENOSPC|no space left/i;

/** Names why a model install failed, from the first cause in the chain that says. */
export function classifyInstallFailure(error: unknown): EnvironmentSpeechInstallFailure {
  for (let current = error, depth = 0; current && depth < 6; depth += 1) {
    if (typeof current !== "object") break;
    const { _tag, reason, message, cause } = current as {
      _tag?: unknown;
      reason?: unknown;
      message?: unknown;
      cause?: unknown;
    };
    if (_tag === "SpeechModelDownloadError")
      return reason === "status" ? "rejected" : "verification";
    if (_tag === "HttpClientError") return "offline";
    if (typeof message === "string" && NO_SPACE.test(message)) return "no-space";
    if (
      typeof reason === "object" &&
      reason !== null &&
      NO_SPACE.test(String((reason as { message?: unknown }).message))
    )
      return "no-space";
    current = cause;
  }
  return "failed";
}
