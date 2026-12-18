const ACP_STDERR_TAIL_MAX_CHARS = 65_536;

const PAIRING_URL_PATTERN = /https?:\/\/[^\s]*\/pair#[^\s]*/gi;
const SIGN_IN_URL_PATTERN = /https?:\/\/accounts\.google\.com[^\s]*/gi;
const BEARER_TOKEN_PATTERN = /\bBearer\s+[A-Za-z0-9._\-+=/]+/gi;
const BASIC_AUTH_PATTERN = /\bAuthorization:\s*Basic\s+\S+/gi;
const API_KEY_HEADER_PATTERN = /\bx-api-key:\s*\S+/gi;
const SECRET_TOKEN_PATTERN =
  /\b(?:sk-[A-Za-z0-9][A-Za-z0-9_-]{7,}|ghp_[A-Za-z0-9]+|xox[a-zA-Z]-[A-Za-z0-9-]+|ya29\.[A-Za-z0-9_-]+|AIza[0-9A-Za-z_-]{20,}|(?:AKIA|ASIA)[0-9A-Z]{16})\b/g;
const SECRET_LABEL = String.raw`[A-Za-z_-]*(?:token|secret|password|passwd|api_?key|apikey)[A-Za-z_-]*`;
// "label": "value" in JSON, then label=value or label: value in text.
const JSON_SECRET_PATTERN = new RegExp(String.raw`("${SECRET_LABEL}"\s*:\s*)"[^"]*"`, "gi");
const LABELLED_SECRET_PATTERN = new RegExp(
  String.raw`\b(${SECRET_LABEL}\s*[=:]\s*)(?!\[redacted\])[^\s"&,;]+`,
  "gi",
);
// A long base64 or hex run after a label that names a secret, such as "client secret <value>".
const UNLABELLED_SECRET_PATTERN = new RegExp(
  String.raw`\b((?:key|token|secret|password)\s+)[A-Za-z0-9+/_-]{20,}={0,2}`,
  "gi",
);

export function appendAcpStderrTail(current: string, chunk: string): string {
  const next = `${current}${chunk}`;
  return next.length <= ACP_STDERR_TAIL_MAX_CHARS ? next : next.slice(-ACP_STDERR_TAIL_MAX_CHARS);
}

export function sanitizeAcpStderrExcerpt(
  text: string,
  homeDirectory: string,
  environment: NodeJS.ProcessEnv = process.env,
): string {
  let result = text.replaceAll("\0", "");
  const homes = [environment.HOME, environment.USERPROFILE, homeDirectory].filter(
    (value): value is string => typeof value === "string" && value.length > 1,
  );
  for (const home of new Set(homes)) {
    result = result.split(home).join("~");
  }
  result = result
    .replace(PAIRING_URL_PATTERN, "[pairing-url]")
    .replace(SIGN_IN_URL_PATTERN, "[sign-in-url]")
    .replace(BEARER_TOKEN_PATTERN, "Bearer [redacted]")
    .replace(BASIC_AUTH_PATTERN, "Authorization: Basic [redacted]")
    .replace(API_KEY_HEADER_PATTERN, "x-api-key: [redacted]")
    .replace(SECRET_TOKEN_PATTERN, "[redacted]")
    .replace(JSON_SECRET_PATTERN, '$1"[redacted]"')
    .replace(LABELLED_SECRET_PATTERN, "$1[redacted]")
    .replace(UNLABELLED_SECRET_PATTERN, "$1[redacted]");
  return result.trim();
}
