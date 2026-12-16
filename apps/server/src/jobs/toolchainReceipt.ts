export const MAX_TOOLCHAIN_RECEIPT_BYTES = 8192;

export interface JobToolchain {
  readonly preset: string;
  readonly attempt: string;
}

const errorCodes = [
  "unknown_preset",
  "invalid_workdir",
  "checkout_mismatch",
  "invalid_manifest",
  "unsupported_project_pin",
  "tool_unavailable",
  "version_mismatch",
  "probe_failed",
  "internal_error",
] as const;

type ToolchainErrorCode = (typeof errorCodes)[number];

export interface ToolchainReceipt extends JobToolchain {
  readonly version: 1;
  readonly status: "ready" | "rejected";
  readonly worker: string;
  readonly cwd: string | null;
  readonly presetRevision: string | null;
  readonly gitRevision: string | null;
  readonly manifestSha256: string | null;
  readonly tools: ReadonlyArray<{
    readonly name: string;
    readonly version: string;
    readonly provenance: "managed" | "project";
  }>;
  readonly error: { readonly code: ToolchainErrorCode; readonly message: string } | null;
}

const record = (input: unknown, keys: ReadonlyArray<string>): input is Record<string, unknown> =>
  typeof input === "object" &&
  input !== null &&
  Object.keys(input).length === keys.length &&
  keys.every((key) => Object.hasOwn(input, key));

const printable = (input: unknown, maxBytes: number): input is string =>
  typeof input === "string" &&
  input.length > 0 &&
  Buffer.byteLength(input) <= maxBytes &&
  !/\p{Cc}/u.test(input);

const optionalMatch = (input: unknown, pattern: RegExp) =>
  input === null || (typeof input === "string" && pattern.test(input));

export function decodeToolchainReceipt(
  bytes: Buffer,
  expected: JobToolchain,
): ToolchainReceipt | undefined {
  if (bytes.length > MAX_TOOLCHAIN_RECEIPT_BYTES || bytes.at(-1) !== 10) return undefined;
  let value: unknown;
  try {
    const line = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, -1));
    if (line.includes("\n") || line.includes("\r")) return undefined;
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (
    !record(value, [
      "version",
      "attempt",
      "status",
      "preset",
      "presetRevision",
      "worker",
      "cwd",
      "gitRevision",
      "manifestSha256",
      "tools",
      "error",
    ]) ||
    value.version !== 1 ||
    value.attempt !== expected.attempt ||
    value.preset !== expected.preset ||
    !printable(value.worker, 256) ||
    !(value.cwd === null || (printable(value.cwd, 4096) && value.cwd.startsWith("/"))) ||
    !optionalMatch(value.presetRevision, /^[\x21-\x7e]{1,256}$/u) ||
    !optionalMatch(value.gitRevision, /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u) ||
    !optionalMatch(value.manifestSha256, /^[a-f0-9]{64}$/u) ||
    !Array.isArray(value.tools) ||
    value.tools.length > 16 ||
    !value.tools.every(
      (tool: unknown) =>
        record(tool, ["name", "version", "provenance"]) &&
        printable(tool.name, 128) &&
        printable(tool.version, 256) &&
        (tool.provenance === "managed" || tool.provenance === "project"),
    )
  )
    return undefined;
  if (value.status === "ready") {
    if (value.presetRevision === null || value.cwd === null || value.error !== null)
      return undefined;
  } else if (value.status === "rejected") {
    const error = value.error;
    if (
      !record(error, ["code", "message"]) ||
      !errorCodes.some((code) => code === error.code) ||
      !printable(error.message, 256)
    )
      return undefined;
  } else return undefined;
  return value as unknown as ToolchainReceipt;
}
