const ROW = "[data-sidebar-row]";
const ITEM = "[data-sidebar-list-index]";
const CONTROL = "button, a[href], input, select, textarea, [tabindex]";
// Marks controls the tree took out of the Tab order with their own tabindex, so it restores
// exactly those.
const ROVED = "data-sidebar-roved";

/**
 * A virtualized list mounts only rows near its viewport, so DOM order is not list order. Past one
 * item's rows the tree asks the list to walk its data from `from`, mounting items, and hands each
 * item's rows to `pick` until it returns a row or "stop"; the list cancels and calls `done`.
 */
export const SIDEBAR_LIST_SEEK_EVENT = "sidebar-list-seek";
export interface SidebarListSeekDetail {
  /** The data index to start next to; -1 starts at the first item, Infinity at the last. */
  readonly from: number;
  readonly direction: 1 | -1;
  readonly pick: (rows: readonly HTMLElement[]) => HTMLElement | "stop" | undefined;
  readonly done: (row: HTMLElement | undefined) => void;
}

/**
 * Asks the list holding the row to scroll it into view. A virtualized list positions rows it has
 * not measured from estimates, so it scrolls by data index and settles on the row once the rows
 * around it are measured. Outside such a list the row scrolls itself.
 */
export const SIDEBAR_LIST_REVEAL_EVENT = "sidebar-list-reveal";
export interface SidebarListRevealDetail {
  readonly done: () => void;
}
export function revealSidebarRow(row: HTMLElement): Promise<void> {
  return new Promise((resolve) => {
    const handled = !row.dispatchEvent(
      new CustomEvent<SidebarListRevealDetail>(SIDEBAR_LIST_REVEAL_EVENT, {
        bubbles: true,
        cancelable: true,
        detail: { done: resolve },
      }),
    );
    if (handled) return;
    row.scrollIntoView({ block: "nearest" });
    resolve();
  });
}

/** Ref callback for a sidebar list; installs its keyboard navigation and returns its cleanup. */
export function attachSidebarTree(element: HTMLElement | null) {
  return element ? installSidebarTree(element) : undefined;
}

/**
 * Arrow keys move focus between rows without opening them, as in VS Code's list commands. One row
 * is in the Tab order at a time (the focused one, else the open thread, else the first), so Tab
 * enters and leaves the list in one step and the arrows move within it.
 */
export function installSidebarTree(root: HTMLElement) {
  let focusedId: string | undefined;
  let focusedParent: string | undefined;
  // Where the focused row sat: its list item's data index, or its position among the rows.
  let focusedPosition = -1;
  let ownsFocus = false;
  let contextMenuRow: HTMLElement | undefined;

  const isVisibleRow = (row: HTMLElement) => {
    const hidden = row.closest('[hidden], [inert], [aria-hidden="true"]');
    // A dialog can temporarily make the whole workspace inert. Keep rows navigable
    // for its return while still excluding exiting row clones.
    return (!hidden || !root.contains(hidden)) && !row.matches(":disabled");
  };
  const itemOf = (row: HTMLElement) => {
    const item = row.closest<HTMLElement>(ITEM);
    return item && root.contains(item) ? item : null;
  };
  const indexOf = (item: HTMLElement) => Number(item.dataset.sidebarListIndex);
  // Mounted rows in list order: by their item's data index, then document order within an item.
  const visibleRows = () => {
    const rows = Array.from(root.querySelectorAll<HTMLElement>(ROW)).filter(isVisibleRow);
    const order = new Map(
      rows.map((row, position) => {
        const item = itemOf(row);
        return [row, item ? indexOf(item) : position] as const;
      }),
    );
    return rows.toSorted((a, b) => order.get(a)! - order.get(b)!);
  };
  const rowsIn = (item: HTMLElement) =>
    Array.from(item.querySelectorAll<HTMLElement>(ROW)).filter(isVisibleRow);
  const rowById = (id: string | undefined) =>
    id === undefined
      ? null
      : root.querySelector<HTMLElement>(`[data-sidebar-row="${CSS.escape(id)}"]`);

  const ownerRow = (element: HTMLElement) => {
    const row = element.closest<HTMLElement>(ROW);
    if (row) return row;
    const linked = element.dataset.sidebarActionFor;
    return linked ? rowById(linked) : null;
  };

  const updateTabStop = () => {
    const rows = Array.from(root.querySelectorAll<HTMLElement>(ROW));
    const stop =
      rows.find((row) => row.dataset.sidebarRow === focusedId && isVisibleRow(row)) ??
      rows.find((row) => row.getAttribute("aria-current") === "page" && isVisibleRow(row)) ??
      visibleRows()[0];
    for (const row of rows) {
      const tabIndex = row === stop ? 0 : -1;
      if (row.tabIndex !== tabIndex) row.tabIndex = tabIndex;
    }
    // A row's own controls (pin, settle, links) follow it: in the Tab order only with the stop.
    const stopItem = stop?.closest(ITEM) ?? null;
    for (const control of root.querySelectorAll<HTMLElement>(CONTROL)) {
      if (control.matches(ROW)) continue;
      const item = control.closest(ITEM);
      if (!item) continue;
      if (item === stopItem) {
        const original = control.getAttribute(ROVED);
        if (original === null) continue;
        control.removeAttribute(ROVED);
        if (original === "") control.removeAttribute("tabindex");
        else control.setAttribute("tabindex", original);
      } else if (!control.hasAttribute(ROVED) && control.tabIndex >= 0) {
        control.setAttribute(ROVED, control.getAttribute("tabindex") ?? "");
        control.tabIndex = -1;
      }
    }
  };

  const focusRow = (row: HTMLElement) => {
    row.focus({ preventScroll: true });
    void revealSidebarRow(row);
  };

  // Walks rows from `row` in `direction`, handing them to `pick` in order. Rows of one list item
  // are in the DOM together; past them, the list walks its data.
  const walk = (row: HTMLElement, direction: 1 | -1, pick: SidebarListSeekDetail["pick"]): void => {
    const item = itemOf(row);
    const scope = item ? rowsIn(item) : visibleRows();
    const position = scope.indexOf(row);
    const ahead = direction === 1 ? scope.slice(position + 1) : scope.slice(0, position).reverse();
    const local = pick(ahead);
    if (local === "stop") return;
    if (local) return focusRow(local);
    if (!item) return;
    seek(row, indexOf(item), direction, pick);
  };
  const seek = (
    from: HTMLElement,
    index: number,
    direction: 1 | -1,
    pick: SidebarListSeekDetail["pick"],
  ) => {
    from.dispatchEvent(
      new CustomEvent<SidebarListSeekDetail>(SIDEBAR_LIST_SEEK_EVENT, {
        bubbles: true,
        cancelable: true,
        detail: {
          from: index,
          direction,
          pick,
          done: (target) => {
            if (target) focusRow(target);
          },
        },
      }),
    );
  };
  const first = (rows: readonly HTMLElement[]) => rows[0];

  // A row that moves shelves remounts and drops focus to the body; follow it.
  const restoreFocus = () => {
    updateTabStop();
    if (!ownsFocus || focusedId === undefined) return;
    const active = document.activeElement;
    const lost =
      active === document.body ||
      (active instanceof HTMLElement &&
        root.contains(active) &&
        active.matches(ROW) &&
        !isVisibleRow(active));
    if (!lost) return;
    const rows = visibleRows();
    const positionOf = (candidate: HTMLElement) => {
      const item = itemOf(candidate);
      return item ? indexOf(item) : rows.indexOf(candidate);
    };
    const target =
      rowById(focusedId) ??
      rowById(focusedParent) ??
      rows.find((candidate) => positionOf(candidate) >= focusedPosition) ??
      rows.at(-1);
    // A settled row moves to the bottom shelf; scrolling after it fights the route reveal.
    target?.focus({ preventScroll: true });
  };

  // Clicking non-focusable content, including empty list space, drops focus to the body
  // without a focusin event. A click on the focused row fires no focusin either.
  const onPointerDown = (event: PointerEvent) => {
    const focusable =
      event.target instanceof Element
        ? event.target.closest(`${ROW}, button, a[href], input, [tabindex]`)
        : null;
    ownsFocus = focusable !== null && root.contains(focusable);
  };
  const onFocus = (event: FocusEvent) => {
    ownsFocus = root.contains(event.target as Node);
    if (!ownsFocus || !(event.target instanceof HTMLElement)) return;
    const row = ownerRow(event.target);
    if (!row) return;
    focusedId = row.dataset.sidebarRow;
    focusedParent = row.dataset.sidebarParent;
    const item = itemOf(row);
    focusedPosition = item ? indexOf(item) : visibleRows().indexOf(row);
    updateTabStop();
  };
  const onKeyDown = (event: KeyboardEvent) => {
    const row = event.target;
    if (
      !event.defaultPrevented &&
      !event.isComposing &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) &&
      row instanceof HTMLElement &&
      row.matches(ROW)
    ) {
      event.preventDefault();
      event.stopPropagation();
      contextMenuRow = row;
      return;
    }
    if (
      event.defaultPrevented ||
      event.isComposing ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey
    )
      return;
    if (!(row instanceof HTMLElement) || !row.matches(ROW)) return;
    switch (event.key) {
      case "ArrowDown":
        walk(row, 1, first);
        break;
      case "ArrowUp":
        walk(row, -1, first);
        break;
      case "Home":
      case "End": {
        const forward = event.key === "Home";
        if (itemOf(row)) {
          seek(row, forward ? -1 : Number.POSITIVE_INFINITY, forward ? 1 : -1, first);
        } else {
          const rows = visibleRows();
          const edge = forward ? rows[0] : rows.at(-1);
          if (edge) focusRow(edge);
        }
        break;
      }
      case "ArrowRight":
        if (row.getAttribute("aria-expanded") === "false") row.click();
        else
          walk(
            row,
            1,
            (rows) =>
              rows.find(
                (candidate) => candidate.dataset.sidebarParent === row.dataset.sidebarRow,
              ) ?? (rows.length > 0 ? "stop" : undefined),
          );
        break;
      case "ArrowLeft": {
        if (row.getAttribute("aria-expanded") === "true") {
          row.click();
          break;
        }
        const parent = row.dataset.sidebarParent;
        if (parent === undefined) break;
        // Siblings under the same parent sit between a row and its parent.
        walk(row, -1, (rows) => {
          for (const candidate of rows) {
            if (candidate.dataset.sidebarRow === parent) return candidate;
            if (candidate.dataset.sidebarParent !== parent) return "stop";
          }
          return undefined;
        });
        break;
      }
      // Row handlers own Enter, Space, F2 rename, and the context menu.
      default:
        return;
    }
    event.preventDefault();
    event.stopPropagation();
  };
  const onKeyUp = (event: KeyboardEvent) => {
    if (!contextMenuRow || (event.key !== "ContextMenu" && event.key !== "F10")) return;
    const row = contextMenuRow;
    contextMenuRow = undefined;
    event.preventDefault();
    event.stopPropagation();
    if (document.activeElement !== row || !row.isConnected) return;
    const rect = row.getBoundingClientRect();
    // Like VS Code's list, suppress keydown and open on release. Reuse the row's
    // selection-aware handler, including its Electron native menu route.
    row.dispatchEvent(
      // A PointerEvent, as Chromium sends, keeps button -1 (a MouseEvent clamps it to 0),
      // which contextMenuSourceOf reads as a keyboard-opened menu.
      new PointerEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        button: -1,
        clientX: rect.left,
        clientY: rect.bottom,
      }),
    );
  };
  const observer = new MutationObserver(restoreFocus);
  observer.observe(root, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["hidden", "inert", "aria-hidden", "aria-current"],
  });
  updateTabStop();
  document.addEventListener("focusin", onFocus);
  document.addEventListener("pointerdown", onPointerDown, true);
  root.addEventListener("keydown", onKeyDown, true);
  root.addEventListener("keyup", onKeyUp, true);
  return () => {
    observer.disconnect();
    document.removeEventListener("focusin", onFocus);
    document.removeEventListener("pointerdown", onPointerDown, true);
    root.removeEventListener("keydown", onKeyDown, true);
    root.removeEventListener("keyup", onKeyUp, true);
  };
}
