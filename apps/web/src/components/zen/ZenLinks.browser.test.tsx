import type { ThreadDigest, ZenDigestPart } from "@t3tools/contracts";
import type { ZenItem } from "@t3tools/client-runtime/state/zen-queue";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import "../../index.css";

import { ZenDigestBody } from "./ZenCardParts";
import { ZenDigestContent, ZenDigestDecisionItem } from "./ZenDigestContent";
import { ZenOption } from "./ZenOption";
import { ZenQuestionAsk } from "./ZenQuestions";
import { zenDigestQuestions, zenDigestView } from "./zenDigest.logic";

const SAMSUNG = "https://www.ebay.example/itm/samsung-970";
const ORDER = "https://shop.example/order/1";
const frame = (width: number, height: number) => {
  const container = document.createElement("div");
  container.style.cssText = `position:fixed;top:0;left:0;width:${width}px;height:${height}px;display:flex;flex-direction:column`;
  return container;
};
const threadRef = { environmentId: "e", threadId: "t" } as never;
const part = (over: Record<string, unknown>) =>
  ({
    kind: "answer",
    answers: null,
    topic: "topic",
    headline: "Order placed",
    blocks: [],
    focus: null,
    facts: [],
    state: "done",
    user_action: null,
    ...over,
  }) as unknown as ZenDigestPart;
const digestOf = (parts: ZenDigestPart[]) =>
  ({ status: "ready", title: "t", asks: [], blocks: [], parts }) as unknown as ThreadDigest;
const anchors = (root: HTMLElement) => [...root.querySelectorAll<HTMLAnchorElement>("a[href]")];

describe("links on a card", () => {
  it("links a fact on its name, in a new tab", async () => {
    await using screen = await render(
      <ZenQuestionAsk
        ask="Allow PCIe 3.0?"
        phone={false}
        facts={[{ label: "Samsung price", value: "185 EUR", url: SAMSUNG }]}
      />,
      { container: frame(600, 200) },
    );
    const [link] = anchors(screen.container);
    expect(link?.textContent).toContain("Samsung price");
    expect(link?.getAttribute("href")).toBe(SAMSUNG);
    expect(link?.getAttribute("target")).toBe("_blank");
    expect(link?.getAttribute("rel")).toContain("noopener");
  });

  it("lists the links of an answer quietly under its headline", async () => {
    const view = zenDigestView(
      digestOf([part({ links: [{ label: "The order", url: ORDER }] })]),
      () => null,
    )!;
    await using screen = await render(
      <ZenDigestBody view={view} threadRef={threadRef} onOpenFull={() => {}} />,
      { container: frame(600, 300) },
    );
    const [link] = anchors(screen.container);
    expect(link?.textContent).toContain("The order");
    expect(link?.getAttribute("href")).toBe(ORDER);
    expect(link?.getAttribute("target")).toBe("_blank");
  });

  it("shows each url once on a card, on the option, though facts repeat it", async () => {
    const ssd = part({
      kind: "question",
      ask: "Allow PCIe 3.0?",
      short: "SSD",
      facts: [
        { label: "Samsung price", value: "185 EUR", url: SAMSUNG },
        { label: "Samsung wear", value: "40 % used", url: SAMSUNG },
      ],
      options: [
        { label: "Allow PCIe 3.0", detail: null, recommended: false, url: SAMSUNG },
        { label: "Keep the rule", detail: null, recommended: true },
      ],
    });
    const digest = digestOf([ssd]);
    const questions = zenDigestQuestions(digest);
    const item = { key: "links-1" } as unknown as ZenItem;
    await using screen = await render(
      <>
        <ZenDigestContent
          view={zenDigestView(digest, () => null)!}
          questions={questions}
          item={item}
          online
          phone={false}
          threadRef={threadRef}
          onOpenFull={() => {}}
        />
        <ZenDigestDecisionItem
          part="options"
          item={item}
          questions={questions}
          online
          phone={false}
          threadRef={threadRef}
        />
      </>,
      { container: frame(700, 600) },
    );
    expect(
      anchors(screen.container).filter((link) => link.getAttribute("href") === SAMSUNG),
    ).toHaveLength(1);
    // The one link is the option's own button.
    expect(
      screen.container.querySelector("[data-zen-option] a, [data-zen-option-link]"),
    ).not.toBeNull();
  });
});

describe("an option's link button", () => {
  const option = (phone: boolean, onSelect: () => void) => (
    <ZenOption
      index={0}
      label="Allow PCIe 3.0"
      description="Samsung, 185 EUR"
      recommended={false}
      certainty={null}
      multiSelect={false}
      state="idle"
      disabled={false}
      phone={phone}
      url={SAMSUNG}
      onSelect={onSelect}
    />
  );

  it.each([
    { phone: false, size: 44 },
    { phone: true, size: 48 },
  ])(
    "is at least $size px wide at the row's right edge (phone: $phone)",
    async ({ phone, size }) => {
      await using screen = await render(
        option(phone, () => {}),
        { container: frame(phone ? 390 : 700, 200) },
      );
      const link = screen.container.querySelector<HTMLAnchorElement>("[data-zen-option-link]")!;
      const box = link.getBoundingClientRect();
      expect(box.width).toBeGreaterThanOrEqual(size);
      expect(box.height).toBeGreaterThanOrEqual(size);
      const row = screen.container.querySelector("[data-zen-option]")!.getBoundingClientRect();
      expect(Math.abs(box.right - row.right)).toBeLessThanOrEqual(1);
      expect(link.getAttribute("target")).toBe("_blank");
      expect(link.getAttribute("rel")).toContain("noopener");
    },
  );

  it("opens the listing without picking the option, and a tap on the row still picks", async () => {
    const picked = vi.fn();
    await using screen = await render(option(false, picked), { container: frame(700, 200) });
    const link = screen.container.querySelector<HTMLAnchorElement>("[data-zen-option-link]")!;
    // The page never navigates in the test: stop the default of the click.
    link.addEventListener("click", (event) => event.preventDefault());
    link.click();
    expect(picked).not.toHaveBeenCalled();
    (screen.container.querySelector("[data-zen-option]") as HTMLElement).click();
    expect(picked).toHaveBeenCalledTimes(1);
  });
});
