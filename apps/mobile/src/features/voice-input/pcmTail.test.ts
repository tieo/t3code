import { expect, it } from "vite-plus/test";

import { followPcmFile } from "./pcmTail";

it("feeds samples as the file grows, keeps a split sample for the next read, and drains on finish", async () => {
  const written: number[] = [];
  let offset = 0;
  const fed: number[][] = [];
  const tail = followPcmFile({
    read: async (max) => {
      const bytes = Uint8Array.from(written.slice(offset, offset + max));
      offset += bytes.length;
      return bytes;
    },
    feed: (pcm) => fed.push([...pcm]),
    signal: new AbortController().signal,
    intervalMs: 1,
  });
  // 0x4000 = 0.5, then the low byte of -0.5 (0xC000) alone.
  written.push(0x00, 0x40, 0x00);
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(fed).toEqual([[0.5]]);
  written.push(0xc0);
  await tail.finish();
  expect(fed).toEqual([[0.5], [-0.5]]);
});
