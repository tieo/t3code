import { describe, expect, it } from "vite-plus/test";

import { zenCardWords } from "./zenPlainText";

const SHORT = "Done: the hook is in.";
const LONG = `First line of a long message.\n${"More words. ".repeat(80)}`;

describe("zenCardWords", () => {
  it("shows a skipped digest's text plainly, without the unknown mark", () => {
    expect(zenCardWords("skipped", LONG)).toEqual({ mode: "plain", text: LONG });
    expect(zenCardWords("skipped", SHORT)).toEqual({ mode: "plain", text: SHORT });
  });

  it("keeps the unknown mark for a failed digest and the pending mark for a pending one", () => {
    expect(zenCardWords("failed", SHORT)).toEqual({ mode: "unknown", line: SHORT });
    expect(zenCardWords("pending", LONG)).toEqual({
      mode: "pending",
      line: "First line of a long message.",
    });
  });

  it("shows a short message with no digest plainly and marks a long one", () => {
    expect(zenCardWords(null, SHORT)).toEqual({ mode: "plain", text: SHORT });
    expect(zenCardWords(null, LONG)).toEqual({
      mode: "unknown",
      line: "First line of a long message.",
    });
  });
});
