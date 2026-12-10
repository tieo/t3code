import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import {
  installSidebarTree,
  SIDEBAR_LIST_SEEK_EVENT,
  type SidebarListSeekDetail,
} from "./sidebarTree";

function setup() {
  const root = document.createElement("div");
  document.body.append(root);
  let dispose: (() => void) | undefined;
  const row = (id: string, parent?: string) => {
    const element = document.createElement("button");
    element.dataset.sidebarRow = id;
    if (parent) element.dataset.sidebarParent = parent;
    element.textContent = id;
    root.append(element);
    return element;
  };
  return {
    root,
    row,
    install: () => {
      dispose = installSidebarTree(root);
    },
    [Symbol.dispose]() {
      dispose?.();
      root.remove();
    },
  };
}

function press(target: HTMLElement, key: string, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
}

describe("sidebar keyboard navigation", () => {
  it("moves focus without activating rows, clamps at the ends, and keeps one row in the Tab order", () => {
    using tree = setup();
    const first = tree.row("first");
    const second = tree.row("second");
    const last = tree.row("last");
    const activate = vi.fn();
    tree.root.addEventListener("click", activate);
    tree.install();
    first.focus();
    press(first, "ArrowDown");
    expect(document.activeElement).toBe(second);
    press(second, "End");
    expect(document.activeElement).toBe(last);
    press(last, "ArrowDown");
    expect(document.activeElement).toBe(last);
    press(last, "Home");
    expect(document.activeElement).toBe(first);
    expect(activate).not.toHaveBeenCalled();
    expect([first.tabIndex, second.tabIndex, last.tabIndex]).toEqual([0, -1, -1]);
  });

  it("expands a group before entering its first child and returns to the parent", () => {
    using tree = setup();
    const group = tree.row("project");
    group.setAttribute("aria-expanded", "false");
    group.addEventListener("click", () => {
      const expanded = group.getAttribute("aria-expanded") === "true";
      group.setAttribute("aria-expanded", String(!expanded));
      if (expanded) tree.root.querySelector('[data-sidebar-row="thread"]')?.remove();
      else tree.row("thread", "project");
    });
    tree.install();
    group.focus();
    press(group, "ArrowRight");
    expect(group.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(group);
    press(group, "ArrowRight");
    const child = document.activeElement as HTMLElement;
    expect(child.dataset.sidebarRow).toBe("thread");
    press(child, "ArrowLeft");
    expect(document.activeElement).toBe(group);
    press(group, "ArrowLeft");
    expect(group.getAttribute("aria-expanded")).toBe("false");
  });

  it("moves by list order when a virtual list's items sit in another DOM order", () => {
    using tree = setup();
    // Item 0 holds two rows; items sit in the DOM as recycled containers left them.
    const keys = [["a", "a2"], ["b"], ["c"], ["d"]];
    const items = keys.map((rows, index) => {
      const item = document.createElement("div");
      item.dataset.sidebarListIndex = String(index);
      for (const id of rows) {
        const element = document.createElement("button");
        element.dataset.sidebarRow = id;
        item.append(element);
      }
      return item;
    });
    tree.root.append(items[2]!, items[0]!, items[3]!, items[1]!);
    // The list answers seeks by data index; item 3 stands for a row the list mounts on the way.
    tree.root.addEventListener(SIDEBAR_LIST_SEEK_EVENT, (event) => {
      const { from, direction, pick, done } = (event as CustomEvent<SidebarListSeekDetail>).detail;
      event.preventDefault();
      for (
        let index = Math.min(Math.max(from + direction, 0), items.length - 1);
        index >= 0 && index < items.length;
        index += direction
      ) {
        const rows = Array.from(items[index]!.querySelectorAll<HTMLElement>("[data-sidebar-row]"));
        const choice = pick(direction === 1 ? rows : rows.reverse());
        if (choice === "stop") return done(undefined);
        if (choice) return done(choice);
      }
      done(undefined);
    });
    tree.install();
    const focused = () => (document.activeElement as HTMLElement).dataset.sidebarRow;
    const at = (id: string) => tree.root.querySelector<HTMLElement>(`[data-sidebar-row="${id}"]`)!;
    at("a").focus();
    press(at("a"), "ArrowDown");
    expect(focused()).toBe("a2");
    press(at("a2"), "ArrowDown");
    expect(focused()).toBe("b");
    press(at("b"), "ArrowDown");
    expect(focused()).toBe("c");
    press(at("c"), "ArrowUp");
    expect(focused()).toBe("b");
    press(at("b"), "End");
    expect(focused()).toBe("d");
    press(at("d"), "Home");
    expect(focused()).toBe("a");
    expect(
      Array.from(tree.root.querySelectorAll<HTMLElement>("[data-sidebar-row]"))
        .filter((row) => row.tabIndex >= 0)
        .map((row) => row.dataset.sidebarRow),
    ).toEqual(["a"]);
  });

  it("does not pull focus back after a click outside the rows", async () => {
    using tree = setup();
    const first = tree.row("first");
    tree.install();
    const text = document.createElement("p");
    text.textContent = "Chat text";
    document.body.append(text);
    using _text = { [Symbol.dispose]: () => text.remove() };
    const spacer = document.createElement("div");
    spacer.textContent = "Empty list space";
    tree.root.append(spacer);
    for (const target of [text, spacer]) {
      first.focus();
      await userEvent.click(target);
      expect(document.activeElement).toBe(document.body);
      // A status change re-renders the list while the user works elsewhere.
      tree.row(`second-${target.tagName}`);
      // The list's mutation observer callback is queued ahead of this continuation.
      await Promise.resolve();
      expect(document.activeElement).toBe(document.body);
    }
  });
});
