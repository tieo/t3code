import { LegendList, type LegendListRef } from "@legendapp/list/react";
import {
  createContext,
  isValidElement,
  memo,
  use,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";

import { cn } from "~/lib/utils";
import {
  SIDEBAR_LIST_REVEAL_EVENT,
  SIDEBAR_LIST_SEEK_EVENT,
  type SidebarListRevealDetail,
  type SidebarListSeekDetail,
} from "~/lib/sidebarTree";
import { observeResize } from "~/lib/observeResize";
import { getVirtualizedScrollFadeClassName } from "../ui/scroll-area";

export interface SidebarVirtualListItem {
  readonly key: string;
  /** Rows of one type share a size estimate until measured. */
  readonly type: string;
  /** The item's height before it is measured, for rows whose height the layout fixes. */
  readonly estimate?: number;
  /** Spacing and drag labels: hidden from assistive technology, and no keyboard stop. */
  readonly decorative?: boolean;
  /**
   * Built in the parent's render, where the React Compiler keeps an unchanged row's element
   * identical, so the list skips rows whose props did not change.
   */
  readonly node: ReactNode;
}

const EMPTY_KEYS: readonly (string | null)[] = [];

const nextFrames = (count: number) =>
  new Promise<void>((resolve) => {
    const step = (left: number) =>
      left === 0 ? resolve() : requestAnimationFrame(() => step(left - 1));
    step(count);
  });

type Fade = { readonly top: boolean; readonly bottom: boolean };

const fadeOf = (node: HTMLElement, previous: Fade): Fade => {
  const top = node.scrollTop > 1;
  const bottom = node.scrollTop + node.clientHeight < node.scrollHeight - 1;
  return previous.top === top && previous.bottom === bottom ? previous : { top, bottom };
};

/**
 * The sidebar's scrolling list. Only rows near the viewport are mounted, in recycled containers
 * whose DOM order is not list order; each item carries its data index for keyboard navigation. The open thread, the focused row and any row a rename, drag or search
 * highlight owns stay mounted wherever they are. The viewport carries
 * `data-slot="scroll-area-viewport"`, so code looking for the sidebar's scroller finds it.
 */
export function SidebarVirtualList({
  data,
  estimatedItemSize,
  retainedKeys = EMPTY_KEYS,
  raisedKey = null,
  fillSpaceKey,
  grow = true,
  footerSpace = 0,
  className,
  onViewport,
  id,
}: {
  data: readonly SidebarVirtualListItem[];
  /** The height an unmeasured row starts at; rows of one type then average their measurements. */
  estimatedItemSize: number;
  retainedKeys?: readonly (string | null)[];
  /** The item drawn above the others, such as the row a drag carries over the list. */
  raisedKey?: string | null;
  /** An empty item that grows so the items after it sit at the bottom of a short list. */
  fillSpaceKey?: string | undefined;
  /** Fill the sidebar's height; false while nothing is listed keeps an empty state at the top. */
  grow?: boolean;
  /** Extra scroll range below the last item, such as room a drag projects past the end. */
  footerSpace?: number;
  className?: string;
  onViewport?: (viewport: HTMLElement) => (() => void) | void;
  id?: string;
}) {
  const listRef = useRef<LegendListRef>(null);
  const [viewport, setViewport] = useState<HTMLElement | null>(null);
  const [focusedKey, setFocusedKey] = useState<string | null>(null);
  const [fillSpace, setFillSpace] = useState(0);
  const [fade, setFade] = useState<Fade>({ top: false, bottom: false });
  const keys = [
    ...new Set([focusedKey, fillSpaceKey ?? null, ...retainedKeys].filter((key) => key != null)),
  ];
  // A recycled container can render the item object it was handed before the data changed; each
  // key renders its newest element, so a row never shows props from an earlier render.
  const nodeByKey = new Map<string, ReactNode>();
  for (const item of data) nodeByKey.set(item.key, item.node);
  const dataRef = useRef(data);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the keyboard handlers below read the committed data after awaiting the list
  useEffect(() => {
    dataRef.current = data;
  });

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

  // The keyboard tree walks list order, which reaches rows that are not mounted, and reveals rows
  // whose position is still estimated.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- answers the keyboard tree's DOM events on the list's scroll element
  useEffect(() => {
    if (viewport === null) return;
    let disposed = false;
    const itemAt = (index: number) =>
      viewport.querySelector<HTMLElement>(`[data-sidebar-list-index="${index}"]`);
    const onSeek = async (event: Event) => {
      const { from, direction, pick, done } = (event as CustomEvent<SidebarListSeekDetail>).detail;
      const list = listRef.current;
      if (!list) return;
      event.preventDefault();
      const length = dataRef.current.length;
      let index = Math.min(Math.max(from + direction, 0), length - 1);
      for (; index >= 0 && index < dataRef.current.length; index += direction) {
        if (dataRef.current[index]?.decorative) continue;
        let item = itemAt(index);
        if (!item) {
          await list.scrollToIndex({
            index,
            animated: false,
            viewPosition: direction === 1 ? 1 : 0,
          });
          // The list mounts the item on one of its next frames; skipping it would land past it.
          for (let frame = 0; frame < 10 && !item; frame++) {
            await nextFrames(1);
            if (disposed) return;
            item = itemAt(index);
          }
          if (!item) continue;
        }
        const rows = Array.from(item.querySelectorAll<HTMLElement>("[data-sidebar-row]"));
        const choice = pick(direction === 1 ? rows : rows.reverse());
        if (choice === "stop") return done(undefined);
        if (choice) return done(choice);
      }
      done(undefined);
    };
    const onReveal = async (event: Event) => {
      const { done } = (event as CustomEvent<SidebarListRevealDetail>).detail;
      const target = event.target as HTMLElement;
      const item = target.closest<HTMLElement>("[data-sidebar-list-index]");
      const list = listRef.current;
      const entry = item ? dataRef.current[Number(item.dataset.sidebarListIndex)] : undefined;
      if (!list || !entry) return;
      event.preventDefault();
      // The list scrolls by data index; rows mounting on the way are measured, and the row's own
      // box then settles any distance their estimates were off.
      await list.scrollItemIntoView({ item: entry, animated: false });
      await nextFrames(2);
      if (!disposed && target.isConnected) target.scrollIntoView({ block: "nearest" });
      done();
    };
    const seek = (event: Event) => void onSeek(event);
    const reveal = (event: Event) => void onReveal(event);
    viewport.addEventListener(SIDEBAR_LIST_SEEK_EVENT, seek);
    viewport.addEventListener(SIDEBAR_LIST_REVEAL_EVENT, reveal);
    return () => {
      disposed = true;
      viewport.removeEventListener(SIDEBAR_LIST_SEEK_EVENT, seek);
      viewport.removeEventListener(SIDEBAR_LIST_REVEAL_EVENT, reveal);
    };
  }, [viewport]);

  return (
    <NodesContext value={nodeByKey}>
      <LegendList<SidebarVirtualListItem>
        ref={listRef}
        data-slot="scroll-area-viewport"
        id={id}
        // Presentation flattens VoiceOver's list interaction boundary while preserving descendant
        // controls.
        role="presentation"
        data={data as SidebarVirtualListItem[]}
        extraData={fillSpace}
        dataVersion={`${keys.join("\0")}\n${raisedKey ?? ""}`}
        alwaysRender={{ keys }}
        keyExtractor={(item: SidebarVirtualListItem) => item.key}
        getItemType={(item: SidebarVirtualListItem) => item.type}
        estimatedItemSize={estimatedItemSize}
        getFixedItemSize={(item: SidebarVirtualListItem) => item.estimate}
        renderItem={({ item, index }) => (
          <div
            data-sidebar-list-key={item.key}
            data-sidebar-list-index={index}
            data-sidebar-raised={item.key === raisedKey || undefined}
            aria-hidden={item.decorative || item.key === fillSpaceKey || undefined}
            className={item.key === fillSpaceKey ? undefined : "pb-px"}
            style={item.key === fillSpaceKey ? { height: fillSpace } : undefined}
          >
            <RenderSlot itemKey={item.key} fallback={item.node} />
          </div>
        )}
        ListFooterComponent={footerSpace > 0 ? <div style={{ height: footerSpace }} /> : null}
        drawDistance={400}
        recycleItems={false}
        maintainVisibleContentPosition
        className={cn(
          "relative min-h-0 overscroll-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
          // The list's containers clip paint to their box and stack by index; rows that drag, shift
          // for a drop or slide into place travel outside their container, so only layout is
          // contained and the carried row's container stacks on top.
          "[&_div:has(>[data-sidebar-list-key])]:[contain:layout_style]! [&_div:has(>[data-sidebar-raised])]:z-[100000]!",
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
    </NodesContext>
  );
}

// The parent rebuilds every row's element on each of its renders; a row renders again only when
// its element's type, key or props changed, as a memoized row component would.
const sameElement = (previous: ReactNode, next: ReactNode) => {
  if (previous === next) return true;
  if (!isValidElement(previous) || !isValidElement(next)) return false;
  if (previous.type !== next.type || previous.key !== next.key) return false;
  const before = previous.props as Record<string, unknown>;
  const after = next.props as Record<string, unknown>;
  const keys = Object.keys(after);
  return (
    keys.length === Object.keys(before).length &&
    keys.every((key) => Object.is(before[key], after[key]))
  );
};
const RowNode = memo(
  function RowNode(props: { node: ReactNode }) {
    return props.node;
  },
  (previous, next) => sameElement(previous.node, next.node),
);
// The list hands new data to its containers after the parent's commit; reading the newest element
// from context updates every mounted row in the parent's own render pass instead.
const NodesContext = createContext<ReadonlyMap<string, ReactNode>>(new Map());
function RenderSlot(props: { itemKey: string; fallback: ReactNode }) {
  const nodes = use(NodesContext);
  return <RowNode node={nodes.has(props.itemKey) ? nodes.get(props.itemKey) : props.fallback} />;
}
