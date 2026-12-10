import { describe, expect, it } from "vite-plus/test";

import { zenDigestSendText } from "./zenDigestDecision";

describe("zenDigestSendText", () => {
  it("sends his typed note with the pick, and the pick alone when there is no note", () => {
    expect(zenDigestSendText("No, drop it", "  ")).toBe("No, drop it");
    expect(zenDigestSendText("No, drop it", "the seller is far away")).toBe(
      "No, drop it\n\nthe seller is far away",
    );
  });
});
