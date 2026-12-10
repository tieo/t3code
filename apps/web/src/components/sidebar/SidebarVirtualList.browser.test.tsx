import appCss from "../../index.css?inline";
import { describe, expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { installSidebarTree, revealSidebarRow } from "../../lib/sidebarTree";
import { render } from "../../../test/render";
import { SidebarVirtualList, type SidebarVirtualListItem } from "./SidebarVirtualList";

const SHORT = 25;
const TALL = 49;

function items(count: number, options: { estimate?: (index: number) => number } = {}) {
  return Array.from({ length: count }, (_, index): SidebarVirtualListItem => {
    const height = index % 2 === 0 ? SHORT : TALL;
    return {
      key: `item-${index}`,
      type: index % 2 === 0 ? "short" : "tall",
      estimate: options.estimate?.(index) ?? height,
      node: (
        <div style={{ height: height - 1 }}>
          <button type="button" data-sidebar-row={`item-${index}`}>
            item {index}
          </button>
          <button type="button">pin {index}</button>
        </div>
      ),
    };
  });
}

async function mountList(
  data: readonly SidebarVirtualListItem[],
  retainedKeys: readonly string[] = [],
  raisedKey: string | null = null,
) {
  let viewport: HTMLElement | null = null;
  const screen = await render(
    <div style={{ height: 300, width: 200, display: "flex", flexDirection: "column" }}>
      <SidebarVirtualList
        data={data}
        estimatedItemSize={SHORT}
        retainedKeys={retainedKeys}
        raisedKey={raisedKey}
        onViewport={(node) => {
          viewport = node;
          return installSidebarTree(node);
        }}
      />
    </div>,
  );
  await expect.poll(() => viewport).not.toBeNull();
  return { screen, viewport: viewport! };
}

// Rows the list has laid out inside the viewport at its current scroll position.
const rowsInView = (viewport: HTMLElement) => {
  const bounds = viewport.getBoundingClientRect();
  return Array.from(viewport.querySelectorAll<HTMLElement>("[data-sidebar-row]")).filter(
    (element) => {
      const box = element.getBoundingClientRect();
      return box.bottom > bounds.top && box.top < bounds.bottom;
    },
  ).length;
};
const scrollTo = async (viewport: HTMLElement, top: number) => {
  viewport.scrollTop = top;
  await expect.poll(() => rowsInView(viewport)).toBeGreaterThan(0);
};

const row = (key: string) => document.querySelector<HTMLElement>(`[data-sidebar-row="${key}"]`);
const focusedKey = () => (document.activeElement as HTMLElement | null)?.dataset.sidebarRow;
const inView = (viewport: HTMLElement, key: string) => {
  const element = row(key);
  if (!element) return false;
  const box = element.getBoundingClientRect();
  const bounds = viewport.getBoundingClientRect();
  return box.top >= bounds.top - 1 && box.bottom <= bounds.bottom + 1;
};

// Scrolling down and back up in small steps hands the containers of rows leaving one edge to rows
// entering at the other, so DOM order stops following data order.
async function scramble(viewport: HTMLElement) {
  const steps = [
    ...Array.from({ length: 30 }, (_, step) => step * 150),
    ...Array.from({ length: 20 }, (_, step) => 4350 - step * 120),
  ];
  for (const top of steps) await scrollTo(viewport, top);
}

describe("sidebar virtual list", () => {
  it("moves arrow, Home and End focus by data order after scrolling", async () => {
    const { screen, viewport } = await mountList(items(400));
    await using _ = screen;
    await scramble(viewport);

    const mounted = Array.from(
      viewport.querySelectorAll<HTMLElement>("[data-sidebar-list-index]"),
    ).map((item) => Number(item.dataset.sidebarListIndex));
    const start = mounted.toSorted((a, b) => a - b)[Math.floor(mounted.length / 2)]!;
    row(`item-${start}`)!.focus();
    await userEvent.keyboard("{ArrowDown}");
    await expect.poll(focusedKey).toBe(`item-${start + 1}`);
    await userEvent.keyboard("{ArrowUp}{ArrowUp}");
    await expect.poll(focusedKey).toBe(`item-${start - 1}`);

    await userEvent.keyboard("{End}");
    await expect.poll(focusedKey).toBe("item-399");
    await expect.poll(() => inView(viewport, "item-399")).toBe(true);
    await userEvent.keyboard("{Home}");
    await expect.poll(focusedKey).toBe("item-0");
    await expect.poll(() => inView(viewport, "item-0")).toBe(true);
  });

  it("brings the next row into view when the focused row was scrolled far away", async () => {
    const { screen, viewport } = await mountList(items(400));
    await using _ = screen;
    row("item-3")!.focus();
    await scrollTo(viewport, 9000);
    await userEvent.keyboard("{ArrowDown}");
    await expect.poll(focusedKey).toBe("item-4");
    await expect.poll(() => inView(viewport, "item-4")).toBe(true);
  });

  it("keeps one row and its own controls in the Tab order", async () => {
    const { screen, viewport } = await mountList(items(400));
    await using _ = screen;
    const tabStops = () =>
      Array.from(viewport.querySelectorAll<HTMLElement>("[data-sidebar-row]"))
        .filter((element) => element.tabIndex >= 0)
        .map((element) => element.dataset.sidebarRow);
    await expect.poll(tabStops).toEqual(["item-0"]);

    const tabbableControls = () =>
      Array.from(viewport.querySelectorAll<HTMLElement>("button:not([data-sidebar-row])"))
        .filter((control) => control.tabIndex >= 0)
        .map((control) => control.textContent);
    await expect.poll(tabbableControls).toEqual(["pin 0"]);

    row("item-5")!.focus();
    await expect.poll(tabStops).toEqual(["item-5"]);
    await expect.poll(tabbableControls).toEqual(["pin 5"]);
    await scrollTo(viewport, 9000);
    // The Tab stop stays mounted while it is scrolled away, so Tab still enters the list there.
    await expect.poll(tabStops).toEqual(["item-5"]);
  });

  it("reveals a far row exactly even when the rows above it were estimated wrong", async () => {
    // Every unmeasured row starts at the short estimate, so the tall rows above the target
    // move it down as they mount.
    const data = items(400, { estimate: () => SHORT });
    const { screen, viewport } = await mountList(data, ["item-301"]);
    await using _ = screen;
    await expect.poll(() => row("item-301")).not.toBeNull();
    await revealSidebarRow(row("item-301")!);
    await expect.poll(() => inView(viewport, "item-301")).toBe(true);
  });

  it("lets a carried row paint outside its slot and above the rows after it", async () => {
    const { screen } = await mountList(items(400), ["item-2"], "item-2");
    await using _ = screen;
    await expect.poll(() => row("item-3")).not.toBeNull();
    // The app's stylesheet carries the list's container overrides.
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    const slot = (key: string) =>
      document.querySelector(`[data-sidebar-list-key="${key}"]`)!.parentElement!;
    // A drag moves the row by transform past its own slot; a slot that clips paint hides it.
    expect(getComputedStyle(slot("item-3")).contain).not.toContain("paint");
    // Only sticky slots get a numeric z-index; the others are auto.
    const zIndex = (key: string) => Number.parseInt(getComputedStyle(slot(key)).zIndex) || 0;
    expect(zIndex("item-2")).toBeGreaterThan(zIndex("item-3"));
  });

  it("keeps the scroll range when every row type starts at its own size", async () => {
    const { screen, viewport } = await mountList(items(400));
    await using _ = screen;
    await expect.poll(() => rowsInView(viewport)).toBeGreaterThan(0);
    const initial = viewport.scrollHeight;
    await scramble(viewport);
    await scrollTo(viewport, viewport.scrollHeight);
    await expect.poll(() => row("item-399")).not.toBeNull();
    expect(viewport.scrollHeight).toBe(initial);
  });
});
