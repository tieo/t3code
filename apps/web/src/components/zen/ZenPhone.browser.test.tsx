import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import { userEvent } from "vite-plus/test/browser";

import { act, fakeTimers, render } from "../../../test/render";
import "../../index.css";

import { ZenCardHeader, ZenDoneButton } from "./ZenCardParts";
import { ZenDock } from "./ZenDock";
import { ZenOption } from "./ZenOption";
import { ZenPhoneStage } from "./ZenPhoneStage";

const frame = (width: number, height: number) => {
  const container = document.createElement("div");
  container.style.cssText = `position:fixed;top:0;left:0;width:${width}px;height:${height}px;display:flex;flex-direction:column`;
  return container;
};

const touch = (target: Element, type: string, x: number, y = 100) =>
  target.dispatchEvent(
    new PointerEvent(type, { pointerType: "touch", clientX: x, clientY: y, bubbles: true }),
  );

describe("swiping between cards", () => {
  it.each([
    { name: "left goes to the next card", from: 300, to: 20, direction: 1 },
    { name: "right returns to the previous card", from: 20, to: 300, direction: -1 },
  ])("a swipe $name", async ({ from, to, direction }) => {
    const swiped = vi.fn();
    await using screen = await render(
      <ZenPhoneStage
        card={<div style={{ height: 300 }}>card</div>}
        dock={null}
        footer={null}
        onSwipe={swiped}
      />,
      { container: frame(390, 600) },
    );
    const surface = screen.container.querySelector("[data-zen-scroll]")!;
    touch(surface, "pointerdown", from);
    touch(surface, "pointermove", (from + to) / 2);
    touch(surface, "pointermove", to);
    touch(surface, "pointerup", to);
    expect(swiped).toHaveBeenCalledWith(direction);
  });
});

describe("a long press on an option", () => {
  const option = (onSelect: () => void) => (
    <ZenOption
      index={0}
      label="Blade 6 with the first set"
      description="Amazon and gokarli, about 101 EUR in one order, shipping included in the total"
      recommended={false}
      certainty={null}
      multiSelect={false}
      state="idle"
      disabled={false}
      phone
      onSelect={onSelect}
    />
  );

  it("shows its full text and sends nothing", async () => {
    using _timers = fakeTimers();
    const picked = vi.fn();
    await using screen = await render(option(picked), { container: frame(390, 300) });
    const row = screen.container.querySelector("[data-zen-option]")!;
    const detail = () => screen.container.querySelector("[data-zen-detail]")!;
    expect(detail().classList.contains("truncate")).toBe(true);
    touch(row, "pointerdown", 100);
    await act(() => vi.advanceTimersByTime(700));
    touch(row, "pointerup", 100);
    (row as HTMLElement).click();
    expect(picked).not.toHaveBeenCalled();
    expect(detail().classList.contains("truncate")).toBe(false);
  });

  it("still picks on a short tap", async () => {
    using _timers = fakeTimers();
    const picked = vi.fn();
    await using screen = await render(option(picked), { container: frame(390, 300) });
    const row = screen.container.querySelector("[data-zen-option]")!;
    touch(row, "pointerdown", 100);
    vi.advanceTimersByTime(100);
    touch(row, "pointerup", 100);
    (row as HTMLElement).click();
    expect(picked).toHaveBeenCalledTimes(1);
  });
});

describe("the phone dock with the keyboard up", () => {
  it("folds the options and Done away while he types, and brings them back after", async () => {
    function Harness() {
      const [value, setValue] = useState("");
      return (
        <ZenDock
          phone
          value={value}
          onChange={setValue}
          onSubmit={() => {}}
          placeholder="Reply"
          label="Reply"
          submitLabel="Send"
          above={<div data-testid="options">options</div>}
          actions={<ZenDoneButton phone pending={null} onDone={() => {}} />}
        />
      );
    }
    await using screen = await render(<Harness />, { container: frame(390, 520) });
    const shown = () => screen.container.querySelector('[data-testid="options"]') !== null;
    expect(shown()).toBe(true);
    await userEvent.click(screen.container.querySelector("textarea")!);
    await expect.poll(shown).toBe(false);
    expect(screen.container.querySelector("[data-zen-primary]")).toBeNull();
    await userEvent.click(document.body);
    await expect.poll(shown).toBe(true);
  });
});

describe("the phone option rows", () => {
  const row = (recommended: boolean) => (
    <ZenOption
      index={0}
      label="Yes, widen the mandate"
      description="Sells used for 201 EUR median"
      recommended={recommended}
      certainty={75}
      multiSelect={false}
      state="idle"
      disabled={false}
      phone
      onSelect={() => {}}
    />
  );

  it("make the recommended row exactly as high as the others, 56 px", async () => {
    await using plain = await render(row(false), { container: frame(390, 200) });
    await using starred = await render(row(true), { container: frame(390, 200) });
    const height = (root: HTMLElement) =>
      root.querySelector("[data-zen-option]")!.getBoundingClientRect().height;
    expect(height(plain.container)).toBe(56);
    expect(height(starred.container)).toBe(56);
  });
});

describe("the card against its mock, on the phone", () => {
  it("makes Done a compact button, not a full-width bar", async () => {
    await using screen = await render(
      <ZenDock
        phone
        value=""
        onChange={() => {}}
        onSubmit={() => {}}
        placeholder="Reply"
        label="Reply"
        submitLabel="Send"
        actions={<ZenDoneButton phone pending={null} onDone={() => {}} />}
      />,
      { container: frame(390, 200) },
    );
    const width = screen.container
      .querySelector("[data-zen-primary]")!
      .getBoundingClientRect().width;
    expect(width).toBeLessThan(390 / 2);
  });

  it("draws the project's monogram neutral, with no tint of the project's colour", async () => {
    await using screen = await render(
      <ZenCardHeader
        project={
          {
            environmentId: "e",
            workspaceRoot: "/w",
            title: "PowerPrompt",
            faviconPath: null,
            projectIcon: { kind: "monogram", text: "PP", color: "blue" },
          } as never
        }
        since={Date.parse("2026-12-10T20:21:00Z")}
        onOpenProject={() => {}}
        onOpenThread={() => {}}
        more={null}
      />,
      { container: frame(390, 100) },
    );
    const mark = screen.container.querySelector("[data-slot=project-monogram] svg")!;
    expect(getComputedStyle(mark).filter).toContain("grayscale");
  });
});
