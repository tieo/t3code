import { expect, it } from "vite-plus/test";
import { makeReplyFilter } from "./RemoteSpeech.ts";

it("drops an answer the speech host sent twice instead of taking it for the next frame's", () => {
  const replies = makeReplyFilter();
  const text = { committed: "", tentative: "a" };
  expect(replies.accept({ type: "ready" })).toBe(true);
  expect(replies.accept({ type: "ready" })).toBe(false);
  expect(replies.accept({ type: "update", revision: 1, text })).toBe(true);
  expect(replies.accept({ type: "update", revision: 1, text })).toBe(false);
  expect(replies.accept({ type: "update", revision: 2, text })).toBe(true);
  expect(replies.accept({ type: "finished", text: "a" })).toBe(true);
  expect(replies.accept({ type: "finished", text: "a" })).toBe(false);
  expect(replies.dropped).toBe(3);
});
