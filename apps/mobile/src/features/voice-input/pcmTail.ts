/**
 * Follows a 16 kHz mono 16-bit PCM file while the recorder still writes it and hands each new
 * piece on as float samples, so a live stream gets the audio as it is captured.
 */
export function followPcmFile(input: {
  readonly read: (maxBytes: number) => Promise<Uint8Array>;
  readonly feed: (pcm: Float32Array) => void;
  readonly signal: AbortSignal;
  readonly intervalMs?: number;
}) {
  const interval = input.intervalMs ?? 200;
  let carry: number | null = null;
  let draining = false;
  const deliver = (bytes: Uint8Array) => {
    const joined = carry === null ? bytes : Uint8Array.of(carry, ...bytes);
    const even = joined.length - (joined.length % 2);
    carry = even < joined.length ? joined[even]! : null;
    if (even === 0) return;
    const samples = new Float32Array(even / 2);
    for (let i = 0; i < samples.length; i++) {
      const value = joined[i * 2]! | (joined[i * 2 + 1]! << 8);
      samples[i] = (value >= 0x8000 ? value - 0x10000 : value) / 32768;
    }
    input.feed(samples);
  };
  const done = (async () => {
    while (!input.signal.aborted) {
      const bytes = await input.read(64_000);
      if (bytes.length > 0) {
        deliver(bytes);
        continue;
      }
      if (draining) return;
      await new Promise((resolve) => setTimeout(resolve, interval));
    }
  })();
  return {
    /** Reads what the stopped recorder still left in the file, then ends. */
    finish: () => {
      draining = true;
      return done;
    },
  };
}
