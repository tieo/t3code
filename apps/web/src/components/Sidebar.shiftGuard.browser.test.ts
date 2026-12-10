import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../test/render";
import { createSidebarShiftGuard } from "./Sidebar.shiftGuard";

function mountList(container: HTMLElement, names: readonly string[]) {
  const list = document.createElement("ul");
  list.style.cssText = "position: relative; margin: 0; padding: 0; width: 200px; list-style: none";
  const pressed: string[] = [];
  const rows = new Map<string, HTMLLIElement>();
  const add = (name: string) => {
    const row = document.createElement("li");
    row.style.height = "40px";
    const button = document.createElement("button");
    button.textContent = name;
    button.addEventListener("click", () => pressed.push(name));
    row.append(button);
    list.append(row);
    rows.set(name, row);
  };
  for (const name of names) add(name);
  container.append(list);
  const guard = createSidebarShiftGuard(list);
  return {
    pressed,
    guard,
    button: (name: string) => rows.get(name)!.querySelector("button")!,
    add,
    remove: (name: string) => rows.get(name)!.remove(),
    [Symbol.dispose]: () => guard.dispose(),
  };
}

// Fake timers would not do: the browser runner advances them with real time while a userEvent
// command runs, so a slow click could outlast the guard's window before its press lands.
function manualClock() {
  let now = 0;
  const spy = vi.spyOn(performance, "now").mockImplementation(() => now);
  return {
    advance: (ms: number) => void (now += ms),
    [Symbol.dispose]: () => spy.mockRestore(),
  };
}

describe("sidebar shift guard", () => {
  it("drops a press on a row that slid up on its own, then accepts it after the delay", async () => {
    await using screen = await render(null);
    using list = mountList(screen.container, ["A", "B", "C"]);
    using clock = manualClock();

    list.remove("A");
    list.guard.update();
    await userEvent.click(list.button("B"));
    expect(list.pressed).toEqual([]);

    clock.advance(500);
    await userEvent.click(list.button("B"));
    expect(list.pressed).toEqual(["B"]);
  });

  it("keeps rows that did not move, or barely moved, clickable", async () => {
    await using screen = await render(null);
    using list = mountList(screen.container, ["A", "B", "C"]);
    using _clock = manualClock();

    list.remove("C");
    list.button("A").closest("ul")!.style.paddingTop = "2px";
    list.guard.update();
    await userEvent.click(list.button("A"));
    await userEvent.click(list.button("B"));
    expect(list.pressed).toEqual(["A", "B"]);
  });

  it("lets the user act on the row their own press moved", async () => {
    await using screen = await render(null);
    using list = mountList(screen.container, ["A", "B", "C"]);
    using _clock = manualClock();
    list.button("A").addEventListener("click", () => {
      list.remove("A");
      list.guard.update();
    });

    await userEvent.click(list.button("A"));
    await userEvent.click(list.button("B"));
    expect(list.pressed).toEqual(["A", "B"]);
  });
});

describe("sidebar shift guard in a virtual list", () => {
  // A scroll element whose rows sit in absolutely placed containers, as the virtual list puts them.
  function mountVirtual(container: HTMLElement, names: readonly string[]) {
    const viewport = document.createElement("div");
    viewport.style.cssText = "position: relative; height: 120px; width: 200px; overflow-y: auto";
    const content = document.createElement("div");
    content.style.cssText = `position: relative; height: ${names.length * 40}px`;
    viewport.append(content);
    const pressed: string[] = [];
    const rows = new Map<string, HTMLElement>();
    const mount = (name: string, index: number) => {
      const slot = document.createElement("div");
      slot.style.cssText = `position: absolute; top: ${index * 40}px; left: 0; right: 0`;
      const row = document.createElement("div");
      row.dataset.sidebarListKey = name;
      row.style.height = "40px";
      const button = document.createElement("button");
      button.textContent = name;
      button.addEventListener("click", () => pressed.push(name));
      row.append(button);
      slot.append(row);
      content.append(slot);
      rows.set(name, slot);
    };
    container.append(viewport);
    const guard = createSidebarShiftGuard(viewport, { virtual: true });
    return {
      pressed,
      guard,
      mount,
      unmount: (name: string) => rows.get(name)!.remove(),
      button: (name: string) => rows.get(name)!.querySelector("button")!,
      [Symbol.dispose]: () => guard.dispose(),
    };
  }

  it("keeps a row mounted by scrolling clickable", async () => {
    await using screen = await render(null);
    using list = mountVirtual(screen.container, ["A", "B", "C", "D"]);
    using _clock = manualClock();
    const keys = new Set(["A", "B", "C", "D"]);
    list.mount("A", 0);
    list.mount("B", 1);
    list.guard.update(keys);

    // Scrolling mounts C; its key was in the data all along.
    list.mount("C", 2);
    list.guard.update(keys);
    await userEvent.click(list.button("C"));
    expect(list.pressed).toEqual(["C"]);
  });

  it("still drops a press on a row that slid up when a key left the data", async () => {
    await using screen = await render(null);
    using list = mountVirtual(screen.container, ["A", "B", "C"]);
    using clock = manualClock();
    list.mount("A", 0);
    list.mount("B", 1);
    list.guard.update(new Set(["A", "B"]));

    list.unmount("A");
    list.unmount("B");
    list.mount("B", 0);
    list.guard.update(new Set(["B"]));
    await userEvent.click(list.button("B"));
    expect(list.pressed).toEqual([]);

    clock.advance(500);
    await userEvent.click(list.button("B"));
    expect(list.pressed).toEqual(["B"]);
  });
});
