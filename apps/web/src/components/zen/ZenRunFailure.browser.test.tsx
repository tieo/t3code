import { describe, expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import "../../index.css";

import { ZenRunFailureLine } from "./ZenCardParts";

describe("the card of a failed run", () => {
  it("says a provider error in plain words, never the raw message", async () => {
    await using screen = await render(
      <ZenRunFailureLine
        failure={{ kind: "providerError", openThread: false, rawMessage: "ECONNRESET while reading the response" }}
        provider="Claude"
        onOpenThread={() => {}}
      />,
    );
    expect(screen.container.textContent).toContain("Claude stopped with an error");
    expect(screen.container.textContent).not.toContain("ECONNRESET");
    expect(screen.container.querySelector("button")).toBeNull();
  });

  it("says an interrupted run stopped before finishing and opens the thread", async () => {
    let opened = 0;
    await using screen = await render(
      <ZenRunFailureLine
        failure={{ kind: "interrupted", openThread: true, rawMessage: null }}
        provider="Claude"
        onOpenThread={() => (opened += 1)}
      />,
    );
    expect(screen.container.textContent).toContain("stopped before finishing");
    await screen.getByRole("button", { name: /Open thread/ }).click();
    expect(opened).toBe(1);
  });
});
