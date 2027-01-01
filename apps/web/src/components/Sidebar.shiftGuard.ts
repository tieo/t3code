// How long a row the list just moved ignores presses. A click that was already
// on its way when the row slid under the pointer lands within this window.
const MOVED_ROW_PRESS_DELAY_MS = 500;
// Moves this soon after the user's own press or key are theirs, such as the next
// row sliding up after Settle. Same window as Cumulative Layout Shift's
// hadRecentInput.
const OWN_INPUT_WINDOW_MS = 500;

const PRESS_FOLLOW_UPS = ["click", "auxclick", "dblclick", "contextmenu"] as const;

// Editing text cannot move rows. Enter and modified keys in a field can, such as
// sending a message or a shortcut.
function editsText(event: KeyboardEvent) {
  const target = event.target;
  const editable =
    target instanceof HTMLElement &&
    (target.isContentEditable ||
      target instanceof HTMLInputElement ||
      target instanceof HTMLTextAreaElement);
  return editable && event.key !== "Enter" && !event.ctrlKey && !event.metaKey && !event.altKey;
}

type RowTop = { readonly row: HTMLElement; readonly top: number };

function readTops(list: HTMLElement, virtual: boolean) {
  const tops = new Map<Element | string, RowTop>();
  if (virtual) {
    // A virtual list is the scroll element. Its rows sit in positioned containers and can be
    // remounted as other elements, so they are read by key, in content coordinates.
    const origin = list.getBoundingClientRect().top - list.scrollTop - list.offsetTop;
    for (const row of list.querySelectorAll<HTMLElement>("[data-sidebar-list-key]")) {
      tops.set(row.dataset.sidebarListKey!, { row, top: row.getBoundingClientRect().top - origin });
    }
    return tops;
  }
  // Include list.offsetTop so hiding the empty state above the list keeps bottom-aligned rows invariant.
  const listTop = list.offsetTop;
  for (const child of list.children) {
    if (child instanceof HTMLElement)
      tops.set(child, { row: child, top: listTop + child.offsetTop });
  }
  return tops;
}

/**
 * Drops presses on rows that something other than the user just moved, so a
 * thread settling, waking or arriving above the pointer cannot hand its click
 * to the neighbouring row. Call `update` after each commit that can move rows.
 * The list must be positioned so every direct child's offsetTop shares its origin.
 */
export function createSidebarShiftGuard(
  list: HTMLElement,
  options?: { readonly virtual: boolean },
) {
  const virtual = options?.virtual === true;
  const view = list.ownerDocument.defaultView;
  let tops = readTops(list, virtual);
  // A virtual row mounted by scrolling has no earlier top; only a key new to the data arrived.
  let dataKeys: ReadonlySet<string> | null = null;
  const movedAt = new WeakMap<Element, number>();
  let lastInputAt = Number.NEGATIVE_INFINITY;
  // Pointers still down on a dropped press. Only their own release or cancel ends the drop, so
  // a key or another pointer meanwhile cannot hand that press's click to the row.
  const heldDrops = new Set<number>();
  let pressDropped = false;
  let releasedDrop: number | null = null;

  const rowOf = (target: EventTarget | null) => {
    if (virtual) {
      const element = target instanceof Element ? target : null;
      const row = element?.closest("[data-sidebar-list-key]") ?? null;
      return row !== null && list.contains(row) ? row : null;
    }
    let node = target instanceof Node ? target : null;
    while (node !== null && node.parentNode !== list) node = node.parentNode;
    return node instanceof Element ? node : null;
  };
  const swallow = (event: Event) => {
    event.preventDefault();
    event.stopPropagation();
  };
  const onPointerDown = (event: PointerEvent) => {
    // A new press from the same pointer means its earlier release was missed.
    heldDrops.delete(event.pointerId);
    if (releasedDrop === event.pointerId) releasedDrop = null;
    const now = performance.now();
    const row = rowOf(event.target);
    const moved = row === null ? undefined : movedAt.get(row);
    if (moved !== undefined && now - moved < MOVED_ROW_PRESS_DELAY_MS) {
      heldDrops.add(event.pointerId);
      pressDropped = true;
      swallow(event);
      return;
    }
    pressDropped = false;
    lastInputAt = now;
  };
  const onPointerUp = (event: PointerEvent) => {
    const dropped = heldDrops.delete(event.pointerId);
    releasedDrop = dropped ? event.pointerId : null;
    pressDropped = dropped;
    if (dropped) {
      if (rowOf(event.target) !== null) swallow(event);
      return;
    }
    lastInputAt = performance.now();
  };
  const onPointerCancel = (event: PointerEvent) => {
    heldDrops.delete(event.pointerId);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    pressDropped = false;
    if (!editsText(event)) lastInputAt = performance.now();
  };
  const onPressFollowUp = (event: MouseEvent) => {
    // Keyboard activation clicks carry no click count; only pointer presses are dropped.
    if (event.type === "click" && event.detail === 0) return;
    const dropped =
      event instanceof PointerEvent && event.pointerId >= 0
        ? heldDrops.has(event.pointerId) || releasedDrop === event.pointerId
        : pressDropped;
    if (dropped && rowOf(event.target) !== null) swallow(event);
  };

  // Window capture runs before React and dnd-kit see the press.
  view?.addEventListener("pointerdown", onPointerDown, { capture: true });
  view?.addEventListener("pointerup", onPointerUp, { capture: true });
  view?.addEventListener("pointercancel", onPointerCancel, { capture: true });
  view?.addEventListener("keydown", onKeyDown, { capture: true });
  for (const type of PRESS_FOLLOW_UPS) {
    view?.addEventListener(type, onPressFollowUp, { capture: true });
  }

  return {
    /** `keys`: every key in a virtual list's data, mounted or not. */
    update(keys?: ReadonlySet<string>) {
      const previousKeys = dataKeys;
      if (keys) dataKeys = keys;
      const next = readTops(list, virtual);
      const now = performance.now();
      // A list filling from empty slid nothing under the pointer.
      const ownMove = tops.size === 0 || now - lastInputAt < OWN_INPUT_WINDOW_MS;
      for (const [id, { row, top }] of next) {
        const previous = tops.get(id)?.top;
        if (previous === top) continue;
        // A virtual row with no earlier top was mounted by scrolling unless its key is new.
        if (virtual && previous === undefined) {
          if (previousKeys === null || (typeof id === "string" && previousKeys.has(id))) continue;
        }
        // A nudge of under half a row, such as a header settling, still leaves the row the pointer
        // aimed at under it.
        if (previous !== undefined && Math.abs(top - previous) * 2 < row.offsetHeight) continue;
        // The latest move decides: one the user caused clears an earlier mark.
        if (ownMove) movedAt.delete(row);
        else movedAt.set(row, now);
      }
      tops = next;
    },
    dispose() {
      view?.removeEventListener("pointerdown", onPointerDown, { capture: true });
      view?.removeEventListener("pointerup", onPointerUp, { capture: true });
      view?.removeEventListener("pointercancel", onPointerCancel, { capture: true });
      view?.removeEventListener("keydown", onKeyDown, { capture: true });
      for (const type of PRESS_FOLLOW_UPS) {
        view?.removeEventListener(type, onPressFollowUp, { capture: true });
      }
    },
  };
}
