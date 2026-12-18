import type { TranscriptLine, ValidationIssue } from "./ProviderTranscript.ts";

const NEWLINE = 0x0a;
const decoder = new TextDecoder("utf-8", { fatal: true });
const encoder = new TextEncoder();

/** Splits file bytes at newlines. A final newline ends the last line, it does not start an empty one. */
export function splitLines(bytes: Uint8Array): Array<TranscriptLine> {
  const lines: Array<TranscriptLine> = [];
  let start = 0;
  for (let end = bytes.indexOf(NEWLINE); end !== -1; end = bytes.indexOf(NEWLINE, start)) {
    lines.push(bytes.subarray(start, end));
    start = end + 1;
  }
  if (start < bytes.length) lines.push(bytes.subarray(start));
  return lines;
}

export function joinLines(lines: ReadonlyArray<TranscriptLine>): Uint8Array {
  let size = 0;
  for (const line of lines) size += line.length + 1;
  const out = new Uint8Array(size);
  let at = 0;
  for (const line of lines) {
    out.set(line, at);
    at += line.length;
    out[at++] = NEWLINE;
  }
  return out;
}

export function encodeJsonLine(value: unknown): TranscriptLine {
  return encoder.encode(JSON.stringify(value));
}

export type JsonRecord = Record<string, unknown>;

export function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** null for a line that is no UTF-8 JSON object. */
export function parseJsonLine(line: TranscriptLine): JsonRecord | null {
  try {
    const value: unknown = JSON.parse(decoder.decode(line));
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

/** Faults the result has that the original did not. */
export function introducedIssues(
  before: ReadonlyArray<ValidationIssue>,
  after: ReadonlyArray<ValidationIssue>,
): ReadonlyArray<ValidationIssue> {
  const known = new Set(before.map((issue) => issue.key));
  return after.filter((issue) => !known.has(issue.key));
}
