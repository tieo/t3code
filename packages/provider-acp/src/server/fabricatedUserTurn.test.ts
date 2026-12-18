import { describe, expect, it } from "@effect/vitest";

import { findFabricatedUserTurn } from "./fabricatedUserTurn.ts";

describe("findFabricatedUserTurn", () => {
  it("finds the envelope the model wrote after its reply, with its role label", () => {
    const reply = "Waiting on t3job-1 until 14:44. ";
    const text = `${reply}claude user <USER_REQUEST> T3 job finished </USER_REQUEST>`;
    expect(findFabricatedUserTurn(text)).toBe(reply.length);
  });

  it("finds a bare marker on a later line", () => {
    expect(findFabricatedUserTurn("ok\n<ADDITIONAL_METADATA>\nx")).toBe(3);
  });

  it("leaves the same text inside a fenced block, inline code or no marker alone", () => {
    expect(
      findFabricatedUserTurn("see:\n```xml\n<USER_REQUEST>\nx\n</USER_REQUEST>\n```\ndone"),
    ).toBe(null);
    expect(findFabricatedUserTurn("~~~\n<USER_REQUEST>\n~~~")).toBe(null);
    expect(findFabricatedUserTurn("the `<USER_REQUEST>` tag is wrapped")).toBe(null);
    expect(findFabricatedUserTurn("a < b and <div>")).toBe(null);
  });

  it("finds a marker after a closed fence", () => {
    const text = "```\ncode\n```\n<USER_REQUEST>";
    expect(findFabricatedUserTurn(text)).toBe(text.indexOf("<USER_REQUEST>"));
  });
});
