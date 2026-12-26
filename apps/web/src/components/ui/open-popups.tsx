import { createContext, use, useEffect, useRef, type RefObject } from "react";

type PopupActionsRef = RefObject<{ close: () => void } | null>;

// One entry per mounted popup; a submenu's popup shares its root menu's actions.
const openPopups = new Set<{ actionsRef: PopupActionsRef }>();
const PopupActionsContext = createContext<PopupActionsRef | null>(null);
const openedListeners = new Set<() => void>();

/**
 * True when `element` sits outside every open popup, so anything floating from it would cover
 * that popup. Popups render inside a `*-positioner` slot.
 */
export function coveredByOpenPopup(element: Element): boolean {
  return openPopups.size > 0 && element.closest('[data-slot$="-positioner"]') === null;
}

/** Calls `listener` each time a popup opens; returns the unsubscribe. */
export function subscribePopupOpened(listener: () => void): () => void {
  openedListeners.add(listener);
  return () => {
    openedListeners.delete(listener);
  };
}

/**
 * Popups sit above dialogs so they can open inside one. A dialog opened from the keyboard gets no
 * outside press to dismiss popups opened before it, so it closes them here.
 */
export function closeOpenPopups(): void {
  for (const { actionsRef } of Array.from(openPopups)) actionsRef.current?.close();
}

/** Gives a popup root the actions ref its popup registers with while open. */
export function usePopupActionsRef<Actions extends { close: () => void }>(
  actionsRef: RefObject<Actions | null> | undefined,
): RefObject<Actions | null> {
  const localActionsRef = useRef<Actions | null>(null);
  return actionsRef ?? localActionsRef;
}

export const PopupActionsProvider = PopupActionsContext;

/** Rendered inside a popup's portal, so it is mounted exactly while the popup is open. */
export function OpenPopupRegistration(): null {
  const actionsRef = use(PopupActionsContext);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks this popup in the module-level set while it is mounted
  useEffect(() => {
    if (!actionsRef) return;
    const entry = { actionsRef };
    openPopups.add(entry);
    for (const listener of Array.from(openedListeners)) listener();
    return () => {
      openPopups.delete(entry);
    };
  }, [actionsRef]);
  return null;
}
