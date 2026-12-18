import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/** What Google's VALIDATION_REQUIRED refusal says about the account. */
export interface AntigravityVerification {
  /** Google's own words, such as "Verify your account to continue." */
  readonly message: string;
  /** Where the account verifies itself; absent when the reading carried no link. */
  readonly url?: string;
  readonly linkText?: string;
}

const DEFAULT_MESSAGE = "Verify your account to continue.";
const MAX_FIELD_LENGTH = 512;
// Newer Antigravity builds attach the HTTP JSON body (pretty-printed or compact) to the error.
const ERROR_JSON_START = /\{\s*"error"\s*:/g;
// `agy usage` and older builds state the refusal without the body.
const PLAIN_REFUSAL = /PERMISSION_DENIED \(code 403\): (Verify your account[^\n]{0,256})/;

const Text = Schema.optionalKey(Schema.Unknown);
const decodeBody = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      error: Schema.Struct({
        code: Schema.Literal(403),
        status: Schema.Literal("PERMISSION_DENIED"),
        details: Schema.Array(Schema.Unknown),
      }),
    }),
  ),
);
const decodeInfo = Schema.decodeUnknownOption(
  Schema.Struct({
    "@type": Schema.Literal("type.googleapis.com/google.rpc.ErrorInfo"),
    domain: Schema.Literal("cloudcode-pa.googleapis.com"),
    reason: Schema.Literal("VALIDATION_REQUIRED"),
    metadata: Schema.optionalKey(
      Schema.NullOr(
        Schema.Struct({
          validation_url: Text,
          validation_error_message: Text,
          validation_url_link_text: Text,
        }),
      ),
    ),
  }),
);

const bounded = (value: unknown) =>
  typeof value === "string" && value.trim() !== ""
    ? value.trim().slice(0, MAX_FIELD_LENGTH)
    : undefined;

function balancedJsonObject(text: string, start: number): string | undefined {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return undefined;
}

/**
 * Reads Google's account verification refusal from Antigravity output: the 403 JSON body
 * (`reason: VALIDATION_REQUIRED`) or the one-line "Verify your account" status.
 */
export function findAntigravityVerification(text: string): AntigravityVerification | undefined {
  for (const match of text.matchAll(ERROR_JSON_START)) {
    const json = balancedJsonObject(text, match.index);
    if (json === undefined) continue;
    const body = Option.getOrUndefined(decodeBody(json));
    if (body === undefined) continue;
    for (const detail of body.error.details) {
      const info = Option.getOrUndefined(decodeInfo(detail));
      if (info === undefined) continue;
      const url = bounded(info.metadata?.validation_url);
      const linkText = bounded(info.metadata?.validation_url_link_text);
      return {
        message: bounded(info.metadata?.validation_error_message) ?? DEFAULT_MESSAGE,
        ...(url === undefined ? {} : { url }),
        ...(linkText === undefined ? {} : { linkText }),
      };
    }
  }
  const plain = PLAIN_REFUSAL.exec(text);
  return plain === null ? undefined : { message: plain[1]!.trim() };
}
