import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import type { ProviderAdapterV2MessageDelivery } from "./ProviderAdapter.ts";

const CHUNK_BYTES = 1024 * 1024;
// History files can pass hundreds of megabytes; a message a restart cut off sits near the end.
const HISTORY_TAIL_MAX_BYTES = 64 * 1024 * 1024;
// Lines are stamped by the provider process on the same host; this covers a late flush.
const SENT_AT_MARGIN_MS = 5 * 60 * 1000;

const TIMESTAMP = /"timestamp":\s*"([^"]+)"/;

/** True when a JSONL history line was written before anything sent at `sentAtMs` could be. */
function historyLineBefore(line: string, sentAtMs: number): boolean {
  const stamp = TIMESTAMP.exec(line)?.[1];
  if (stamp === undefined) return false;
  const time = Date.parse(stamp);
  return Number.isFinite(time) && time < sentAtMs - SENT_AT_MARGIN_MS;
}

/**
 * Reads a JSONL history newest line first, a chunk at a time, until `matches` finds the message,
 * a line older than its send proves it absent, or the byte budget runs out (unknown). Only lines
 * `stampedWhenWritten` accepts can prove absence: some histories copy older stamps into new lines.
 */
export const findMessageInHistoryTail = Effect.fn("findMessageInHistoryTail")(function* (input: {
  readonly path: string;
  readonly sentAtMs: number;
  readonly matches: (line: string) => boolean;
  readonly stampedWhenWritten?: (line: string) => boolean;
  readonly maxBytes?: number;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const maxBytes = input.maxBytes ?? HISTORY_TAIL_MAX_BYTES;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* fileSystem.open(input.path, { flag: "r" });
      let position = Number((yield* handle.stat).size);
      let carry = new Uint8Array(0);
      let read = 0;
      const decoder = new TextDecoder();
      while (position > 0) {
        if (read >= maxBytes) return "unknown" satisfies ProviderAdapterV2MessageDelivery;
        const start = Math.max(0, position - CHUNK_BYTES);
        const chunk = new Uint8Array(position - start);
        // A read may return fewer bytes than asked for; an early 0 means the file shrank.
        for (let filled = 0; filled < chunk.length;) {
          const count = yield* handle.read(chunk.subarray(filled), {
            position: BigInt(start + filled),
          });
          if (count === 0) return "unknown" satisfies ProviderAdapterV2MessageDelivery;
          filled += count;
        }
        read += chunk.length;
        position = start;
        const bytes = new Uint8Array(chunk.length + carry.length);
        bytes.set(chunk, 0);
        bytes.set(carry, chunk.length);
        let end = bytes.length;
        // The first piece may continue in the chunk before; it waits for that chunk.
        for (let index = bytes.length - 1; index >= 0; index -= 1) {
          if (bytes[index] !== 0x0a) continue;
          const line = decoder.decode(bytes.subarray(index + 1, end));
          end = index;
          if (line.length === 0) continue;
          if (input.matches(line)) return "delivered" satisfies ProviderAdapterV2MessageDelivery;
          if (
            historyLineBefore(line, input.sentAtMs) &&
            (input.stampedWhenWritten?.(line) ?? true)
          ) {
            return "notDelivered" satisfies ProviderAdapterV2MessageDelivery;
          }
        }
        carry = bytes.slice(0, end);
      }
      const first = decoder.decode(carry);
      if (first.length > 0 && input.matches(first)) {
        return "delivered" satisfies ProviderAdapterV2MessageDelivery;
      }
      return "notDelivered" satisfies ProviderAdapterV2MessageDelivery;
    }),
  );
});

/** Parses a history line, or undefined for a partial or foreign one. */
export function parseHistoryLine(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}
