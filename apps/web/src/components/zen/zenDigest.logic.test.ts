import type { ThreadDigest, ZenDigestPart } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { zenDigestView, zenFirstLine } from "./zenDigest.logic";

const part = (over: Partial<ZenDigestPart>): ZenDigestPart => ({
  kind: "answer",
  answers: null,
  topic: "Cost",
  headline: "Sonnet for scene redesigns",
  blocks: [],
  focus: null,
  facts: [],
  state: "done",
  user_action: null,
  ...over,
});

const digest = (parts: ZenDigestPart[], status: ThreadDigest["status"] = "ready"): ThreadDigest =>
  ({
    status,
    parts,
    asks: [{ id: "U2", messageId: "m-ask" }],
    blocks: [{ id: "B6", messageId: "m-a", text: "| model | cost |\n|---|---|" }],
  }) as unknown as ThreadDigest;

describe("zenDigestView", () => {
  it("leads with the first answer, quotes his message and shows the focus block as is", () => {
    const view = zenDigestView(
      digest([
        part({ kind: "state", headline: "Building" }),
        part({ answers: "U2", focus: "B6" }),
        part({ headline: "Patches have no estimate yet" }),
      ]),
      (id) => (id === "m-ask" ? "by model etc." : null),
    );
    expect(view?.lead.headline).toBe("Sonnet for scene redesigns");
    expect(view?.asked).toEqual({ messageId: "m-ask", text: "by model etc." });
    expect(view?.focus).toContain("| model | cost |");
    expect(view?.more.map((entry) => entry.headline)).toEqual(["Patches have no estimate yet"]);
    expect(view?.state?.headline).toBe("Building");
  });

  it("has no view for a digest that is pending, failed, or only state", () => {
    expect(zenDigestView(digest([part({})], "pending"), () => null)).toBeNull();
    expect(zenDigestView(digest([part({})], "failed"), () => null)).toBeNull();
    expect(zenDigestView(digest([part({ kind: "state" })]), () => null)).toBeNull();
    expect(zenDigestView(null, () => null)).toBeNull();
  });

  it("quotes nothing when his message is not in the thread", () => {
    expect(zenDigestView(digest([part({ answers: "U2" })]), () => null)?.asked).toBeNull();
  });
});

describe("zenFirstLine", () => {
  it("takes the first non-empty line", () => {
    expect(zenFirstLine("\n\n  Done.  \nMore")).toBe("Done.");
  });
});
