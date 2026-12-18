// oxlint-disable effecttsgo/node-builtin-import -- The temporary file, rename and per-path lock run inside the Promise-based stream rewrite.
import * as NodeFSP from "node:fs/promises";
import * as SecureRandom from "effect/crypto/SecureRandom";

export type RefusalReason =
  | "unknown-entry"
  | "not-editable"
  | "broken-chain"
  | "disk-space"
  | "conflict"
  | "running";

// oxlint-disable-next-line effecttsgo/extends-native-error -- Thrown and caught by instanceof inside the Promise-based stream rewrite, never in an Effect failure channel.
export class TranscriptEditRefusal extends Error {
  readonly reason: RefusalReason;
  readonly entry: string | null;
  constructor(reason: RefusalReason, message: string, entry: string | null = null) {
    super(message);
    this.reason = reason;
    this.entry = entry;
  }
}

export const revisionOf = (info: { readonly size: number; readonly mtimeMs: number }): string =>
  `${info.size}:${info.mtimeMs}`;

const tails = new Map<string, Promise<void>>();

/** One writer at a time per file: a second caller starts only after the first has settled. */
export async function withPathLock<A>(path: string, body: () => Promise<A>): Promise<A> {
  const previous = tails.get(path) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => mine);
  tails.set(path, tail);
  await previous;
  try {
    return await body();
  } finally {
    release();
    if (tails.get(path) === tail) tails.delete(path);
  }
}

/** Every write gets a temporary file of its own, so no writer can rename or remove another's. */
const temporaryBeside = (path: string): string =>
  `${path}.editor-tmp.${SecureRandom.uuidV4Unsafe()}`;

const throwIfAborted = (signal: AbortSignal | undefined) => {
  if (signal?.aborted === true) {
    throw signal.reason instanceof Error ? signal.reason : new Error("The write was stopped.");
  }
};

/**
 * Writes the replacement into a temporary file beside `path`, gives it the original's mode, syncs
 * it and renames it over the original, but only while the original is still at
 * `expectedRevision` and the caller has not stopped the write. Removes only its own temporary file.
 */
export async function stageFile(input: {
  readonly path: string;
  readonly expectedRevision: string;
  readonly signal?: AbortSignal | undefined;
  readonly write: (temporary: string) => Promise<void>;
}) {
  const { path, signal } = input;
  const original = await NodeFSP.stat(path);
  const temporary = temporaryBeside(path);
  try {
    throwIfAborted(signal);
    await input.write(temporary);
    const handle = await NodeFSP.open(temporary, "r+");
    try {
      await handle.chmod(original.mode & 0o7777);
      await handle.sync();
    } finally {
      await handle.close();
    }
    return {
      temporary,
      discard: () => NodeFSP.rm(temporary, { force: true }),
      commit: async () => {
        const current = await NodeFSP.stat(path);
        if (revisionOf(current) !== input.expectedRevision) {
          throw new TranscriptEditRefusal(
            "conflict",
            "The transcript changed while it was written.",
          );
        }
        // No await between this check and the rename call: a stopped write never renames.
        throwIfAborted(signal);
        await NodeFSP.rename(temporary, path);
      },
    };
  } catch (error) {
    await NodeFSP.rm(temporary, { force: true });
    throw error;
  }
}

export async function replaceFile(input: Parameters<typeof stageFile>[0]): Promise<void> {
  const staged = await stageFile(input);
  try {
    await staged.commit();
  } catch (error) {
    await staged.discard();
    throw error;
  }
}
