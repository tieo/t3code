import { LegendList, type LegendListRef } from "@legendapp/list/react";
import { memo, useEffect, useRef, useState, type ReactNode } from "react";

import { cn } from "~/lib/utils";
import { SIDEBAR_TREE_EDGE_EVENT, type SidebarTreeEdgeDetail } from "~/lib/sidebarTree";
import { observeResize } from "~/lib/observeResize";
import { getVirtualizedScrollFadeClassName } from "../ui/scroll-area";

export interface SidebarVirtualListItem {
  readonly key: string;
  /** Rows of one type share a size estimate until measured. */
  readonly type: string;
  readonly render: () => ReactNode;
}

const EMPTY_KEYS: readonly (string | null)[] = [];

type Fade = { readonly top: boolean; readonly bottom: boolean };

const fadeOf = (node: HTMLElement, previous: Fade): Fade => {
  const top = node.scrollTop > 1;
  const bottom = node.scrollTop + node.clientHeight < node.scrollHeight - 1;
  return previous.top === top && previous.bottom === bottom ? previous : { top, bottom };
};

// The list re-renders a mounted row only when its data version changes, so each render callback
// gets an id: a row whose callback was rebuilt (new props) renders again, an unchanged one does not.
const renderIds = new WeakMap<object, number>();
let nextRenderId = 0;
const renderIdOf = (render: object) => {
  let id = renderIds.get(render);
  if (id === undefined) {
    id = nextRenderId++;
    renderIds.set(render, id);
  }
  return id;
};

/**
 * The sidebar's scrolling list. Only rows near the viewport are mounted; the open thread, the
 * focused row and any row a rename, drag or search highlight owns stay mounted wherever they are.
 * The viewport carries `data-slot="scroll-area-viewport"`, so code looking for the sidebar's
 * scroller finds it.
 */
export function SidebarVirtualList({
  data,
  estimatedItemSize,
  retainedKeys = EMPTY_KEYS,
  fillSpaceKey,
  grow = true,
  footerSpace = 0,
  className,
  onViewport,
  role,
  id,
  "aria-label": label,
}: {
  data: readonly SidebarVirtualListItem[];
  /** The height an unmeasured row starts at; rows of one type then average their measurements. */
  estimatedItemSize: number;
  retainedKeys?: readonly (string | null)[];
  /** An empty item that grows so the items after it sit at the bottom of a short list. */
  fillSpaceKey?: string | undefined;
  /** Fill the sidebar's height; false while nothing is listed keeps an empty state at the top. */
  grow?: boolean;
  /** Extra scroll range below the last item, such as room a drag projects past the end. */
  footerSpace?: number;
  className?: string;
  onViewport?: (viewport: HTMLElement) => (() => void) | void;
  role: "listbox" | "presentation";
  id?: string;
  "aria-label"?: string;
}) {
  const listRef = useRef<LegendListRef>(null);
  const [viewport, setViewport] = useState<HTMLElement | null>(null);
  const [focusedKey, setFocusedKey] = useState<string | null>(null);
  const [fillSpace, setFillSpace] = useState(0);
  const [fade, setFade] = useState<Fade>({ top: false, bottom: false });
  const keys = [
    ...new Set([focusedKey, fillSpaceKey ?? null, ...retainedKeys].filter((key) => key != null)),
  ];

  const updateFade = () => {
    const node = listRef.current?.getScrollableNode() as HTMLElement | undefined;
    if (node) setFade((previous) => fadeOf(node, previous));
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hands the list's scroll element to the motion, shift guard and keyboard tree that read it
  useEffect(() => {
    if (viewport === null) return;
    return onViewport?.(viewport) ?? undefined;
  }, [onViewport, viewport]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- sizes the bottom spacer from the list's measured content, which only the list knows
  useEffect(() => {
    const list = listRef.current;
    if (viewport === null || !list) return;
    let frame = 0;
    const schedule = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        setFade((previous) => fadeOf(viewport, previous));
        if (!fillSpaceKey) return;
        const state = list.getState();
        // The measured spacer is subtracted, never the pending value, so a resize cannot feed its
        // previous height back into the next estimate.
        const natural = state.contentLength - (state.sizes.get(fillSpaceKey) ?? 0);
        setFillSpace(Math.max(0, viewport.clientHeight - natural));
      });
    };
    const unlisten = list.getState().listen("totalSize", schedule);
    const unobserve = observeResize(viewport, schedule);
    schedule();
    return () => {
      cancelAnimationFrame(frame);
      unobserve();
      unlisten();
    };
  }, [fillSpaceKey, viewport]);

  // Home and End in the keyboard tree reach rows that are not mounted yet.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- answers the keyboard tree's DOM event on the list's scroll element
  useEffect(() => {
    if (viewport === null) return;
    const onEdge = (event: Event) => {
      const detail = (event as CustomEvent<SidebarTreeEdgeDetail>).detail;
      const list = listRef.current;
      if (!list || data.length === 0) return;
      event.preventDefault();
      void list
        .scrollToIndex({
          index: detail.edge === "start" ? 0 : data.length - 1,
          animated: false,
          viewPosition: detail.edge === "start" ? 0 : 1,
        })
        .then(() => requestAnimationFrame(() => requestAnimationFrame(detail.done)));
    };
    viewport.addEventListener(SIDEBAR_TREE_EDGE_EVENT, onEdge);
    return () => viewport.removeEventListener(SIDEBAR_TREE_EDGE_EVENT, onEdge);
  }, [data.length, viewport]);

  return (
    <LegendList<SidebarVirtualListItem>
      ref={listRef}
      data-slot="scroll-area-viewport"
      id={id}
      role={role}
      aria-label={label}
      data={data as SidebarVirtualListItem[]}
      extraData={fillSpace}
      dataVersion={`${keys.join("\0")}\n${data.map((item) => renderIdOf(item.render)).join(",")}`}
      alwaysRender={{ keys }}
      keyExtractor={(item: SidebarVirtualListItem) => item.key}
      getItemType={(item: SidebarVirtualListItem) => item.type}
      estimatedItemSize={estimatedItemSize}
      renderItem={({ item }) => (
        <div
          data-sidebar-list-key={item.key}
          aria-hidden={item.key === fillSpaceKey || undefined}
          className={item.key === fillSpaceKey ? undefined : "pb-px"}
          style={item.key === fillSpaceKey ? { height: fillSpace } : undefined}
        >
          <RenderSlot render={item.render} />
        </div>
      )}
      ListFooterComponent={footerSpace > 0 ? <div style={{ height: footerSpace }} /> : null}
      drawDistance={400}
      recycleItems={false}
      maintainVisibleContentPosition
      className={cn(
        "relative min-h-0 overscroll-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
        grow && "h-0 flex-auto",
        getVirtualizedScrollFadeClassName(fade),
        className,
      )}
      onLoad={() => {
        setViewport((listRef.current?.getScrollableNode() as HTMLElement | undefined) ?? null);
        updateFade();
      }}
      onScroll={updateFade}
      onFocusCapture={(event) => {
        const row = (event.target as HTMLElement).closest<HTMLElement>("[data-sidebar-list-key]");
        // Focus inside a portal still bubbles through the list; keep its owning row mounted.
        if (row?.dataset.sidebarListKey) setFocusedKey(row.dataset.sidebarListKey);
      }}
    />
  );
}

// A row renders again only when its callback is new, so rows the list re-renders for another
// row's change keep their output.
const RenderSlot = memo(function RenderSlot(props: { render: () => ReactNode }) {
  return props.render();
});
