import { expect, it } from "vite-plus/test";

import { followPcmFile } from "./pcmTail";

it("converts the growing file to samples, keeps a sample split across reads, and drains on finish", async () => {
  // 0x4000 = 0.5 and 0xC000 = -0.5; three-byte reads split the second sample.
  const written = [0x00, 0x40, 0x00, 0xc0];
  let offset = 0;
  const fed: number[][] = [];
  const tail = followPcmFile({
    read: async () => {
      const bytes = Uint8Array.from(written.slice(offset, offset + 3));
      offset += bytes.length;
      return bytes;
    },
    feed: (pcm) => fed.push([...pcm]),
    signal: new AbortController().signal,
    intervalMs: 0,
  });
  await tail.finish();
  expect(fed).toEqual([[0.5], [-0.5]]);
});
