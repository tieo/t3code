import { reportClientError } from "@t3tools/client-runtime/errorReporting";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import {
  HTML_RENDER_FULLSCREEN_PARAM,
  htmlRenderFileName,
  htmlRenderMockPinModeMessage,
  htmlRenderMockPinsMessage,
  htmlRenderMockShowStateMessage,
  type HtmlRenderMockPinEvent,
  type HtmlRenderMockState,
  type HtmlRenderReference,
} from "@t3tools/shared/htmlRender";
import { T, useGT, Var } from "gt-react";
import {
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  HandIcon,
  MapPinIcon,
  Maximize2Icon,
  Minimize2Icon,
  RotateCwIcon,
  ZoomInIcon,
  ZoomOutIcon,
} from "lucide-react";
import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";

import { useAssetUrlRefresh } from "~/assets/assetUrls";
import { useLongLivedAssetUrl } from "~/assets/longLivedAssetUrls";
import { cn, randomUUID } from "~/lib/utils";
import { observeResize } from "~/lib/observeResize";
import { HtmlRenderDocument } from "../files/BrowserDocumentFrame";
import { workspaceAssetResource } from "../files/filePreviewMode";
import { Button } from "../ui/button";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuTrigger,
} from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import type { ZenPin } from "./zen.logic";
import { dispatchZen, setZenFocusPin, useZenStore } from "./zenStore";

export type LinkedMock = {
  readonly path: string;
  readonly title: string;
  readonly workspaceRoot: string;
};
type ZenMockPage = HtmlRenderReference | LinkedMock;

const mockPageKey = (page: ZenMockPage) =>
  "path" in page ? `file:${page.path}` : page.attachmentId;

const NO_PINS: ReadonlyArray<ZenPin> = [];

interface ZenPageStates {
  readonly states: ReadonlyArray<HtmlRenderMockState>;
  readonly current: string | null;
}

/** A page is laid out as on a desktop and scaled down to fit, never below a readable scale. */
const LAYOUT_WIDTH = 1440;
const LAYOUT_HEIGHT = 900;
const MIN_FIT_SCALE = 0.75;
const MIN_ZOOM = 0.5;
const MAX_ZOOM = 4;

export interface ZenMockView {
  readonly zoom: number;
  readonly hand: boolean;
}

function fitScale(width: number, height: number, phone: boolean) {
  if (phone) return 1;
  return Math.min(
    1,
    Math.max(MIN_FIT_SCALE, Math.min(width / LAYOUT_WIDTH, height / LAYOUT_HEIGHT)),
  );
}

/**
 * The live page an agent showed: loaded at once, at its real aspect, filling the room it has.
 * Zoom, the hand and full screen belong to the page; flipping goes through every page of the turn.
 */
export function ZenMockPane({
  pinKey,
  environmentId,
  threadRef,
  pages,
  index,
  full,
  phone,
  footer,
  onIndexChange,
  onFullChange,
}: {
  /** The item the pages belong to; notes pinned on them go out with its answer. */
  pinKey: string | null;
  environmentId: EnvironmentId;
  threadRef: ScopedThreadRef;
  pages: ReadonlyArray<ZenMockPage>;
  index: number;
  full: boolean;
  phone: boolean;
  /** The answer controls for the page in view (choose a draft, the options on a phone). */
  footer?: ReactNode;
  onIndexChange: (index: number) => void;
  onFullChange: (full: boolean) => void;
}) {
  const gt = useGT();
  const page = pages[Math.min(index, pages.length - 1)]!;
  const pageKey = mockPageKey(page);
  const linked = pages.some((entry) => "path" in entry);
  const [stage, setStage] = useState({ width: 0, height: 0 });
  const [view, setView] = useState<ZenMockView>({ zoom: 1, hand: false });
  const stageRef = useRef<HTMLDivElement | null>(null);
  const observeStage = (element: HTMLDivElement) => {
    stageRef.current = element;
    setStage({ width: element.clientWidth, height: element.clientHeight });
    return observeResize(element, ([entry]) => {
      if (entry) setStage({ width: entry.contentRect.width, height: entry.contentRect.height });
    });
  };
  const fit = fitScale(stage.width, stage.height, phone);
  const scale = fit * view.zoom;
  const layoutWidth = stage.width > 0 ? Math.round(stage.width / fit) : LAYOUT_WIDTH;
  const layoutHeight = stage.height > 0 ? Math.round(stage.height / fit) : LAYOUT_HEIGHT;
  const percent = Math.round(scale * 100);

  const zoomTo = (zoom: number) => {
    const next = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom));
    const box = stageRef.current;
    // Keep the middle of the view where it is.
    if (box) {
      const ratio = next / view.zoom;
      const centerX = box.scrollLeft + box.clientWidth / 2;
      const centerY = box.scrollTop + box.clientHeight / 2;
      requestAnimationFrame(() => {
        box.scrollLeft = centerX * ratio - box.clientWidth / 2;
        box.scrollTop = centerY * ratio - box.clientHeight / 2;
      });
    }
    setView((current) => ({ ...current, zoom: next }));
  };

  const flip = (direction: 1 | -1) =>
    onIndexChange((index + direction + pages.length) % pages.length);

  // States and pins reach the page through its bridge; a page published without it shows neither.
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const post = (message: unknown) => frameRef.current?.contentWindow?.postMessage(message, "*");
  const [statesByPage, setStatesByPage] = useState<Readonly<Record<string, ZenPageStates>>>({});
  const pageStates = statesByPage[pageKey];
  const states = pageStates?.states ?? [];
  const currentState = states.find((state) => state.id === pageStates?.current) ?? null;
  const showState = (id: string) => post(htmlRenderMockShowStateMessage(id));
  const stepState = (direction: 1 | -1) => {
    if (states.length === 0) return;
    const at = currentState ? states.indexOf(currentState) : -1;
    showState(states[(at + direction + states.length) % states.length]!.id);
  };
  // Runs of one group in page order; a state a page lists twice shows once.
  const stateGroups: Array<{ label: string; states: HtmlRenderMockState[] }> = [];
  const listed = new Set<string>();
  for (const state of states) {
    if (listed.has(state.id)) continue;
    listed.add(state.id);
    const last = stateGroups.at(-1);
    if (last && last.label === state.group) last.states.push(state);
    else stateGroups.push({ label: state.group, states: [state] });
  }

  const pins =
    useZenStore((state) => (pinKey === null ? undefined : state.machine.pins[pinKey]?.pins)) ??
    NO_PINS;
  const pinMode = useZenStore((state) => pinKey !== null && state.machine.pinMode);
  const onPage = (pin: ZenPin) => pin.page === pageKey && pin.state === (currentState?.id ?? null);
  const pagePins = pins.filter(onPage);
  // The page only says where the reader clicked; the note is typed and removed in Zen itself.
  const onPin = (event: HtmlRenderMockPinEvent) => {
    const id = randomUUID();
    dispatchZen({
      type: "pin-add",
      pin: {
        id,
        page: pageKey,
        pageTitle: page.title,
        state: currentState?.id ?? null,
        stateTitle: currentState ? `${currentState.id} ${currentState.title}` : null,
        x: event.x,
        y: event.y,
        label: event.label,
      },
      active: navigator.userActivation?.isActive !== false,
    });
    const kept = Object.values(useZenStore.getState().machine.pins).some((set) =>
      set.pins.some((pin) => pin.id === id),
    );
    if (kept) setZenFocusPin(id);
  };
  const syncPins = () => {
    post(htmlRenderMockPinModeMessage(pinMode));
    post(htmlRenderMockPinsMessage(pagePins));
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors pin mode and this page's pins into the sandboxed page, which draws them
  useEffect(syncPins, [syncPins]);

  // The hand layer sits over the page, so dragging moves the view and two fingers zoom.
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const pinch = useRef<{ distance: number; zoom: number } | null>(null);

  return (
    <div
      data-zen-mock=""
      className={cn(
        "flex min-h-0 min-w-0 flex-1 flex-col gap-2 bg-background px-3 pb-3 sm:px-5 sm:pt-3 sm:pb-4 [@media(max-height:700px)]:gap-1.5 [@media(max-height:700px)]:px-3 [@media(max-height:700px)]:pt-2",
        full && (linked ? "fixed inset-0 z-50" : "absolute inset-0 z-20"),
      )}
      onKeyDown={(event) => {
        if (event.target instanceof HTMLElement && event.target.closest("textarea,input")) return;
        if (event.key === "Escape" && full) {
          event.preventDefault();
          onFullChange(false);
        }
      }}
    >
      {linked && pages.length > 1 ? (
        <div className="flex shrink-0 gap-1 overflow-x-auto" role="group" aria-label={gt`Mocks`}>
          {pages.map((candidate, candidateIndex) => (
            <Button
              key={mockPageKey(candidate)}
              size="sm"
              variant={candidateIndex === index ? "outline" : "ghost-muted"}
              aria-pressed={candidateIndex === index}
              className="shrink-0"
              onClick={() => onIndexChange(candidateIndex)}
              onKeyDown={(event) => {
                if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
                event.preventDefault();
                const direction = event.key === "ArrowRight" ? 1 : -1;
                const next =
                  direction === 1
                    ? (event.currentTarget.nextElementSibling ??
                      event.currentTarget.parentElement?.firstElementChild)
                    : (event.currentTarget.previousElementSibling ??
                      event.currentTarget.parentElement?.lastElementChild);
                if (next instanceof HTMLElement) next.focus();
                onIndexChange((candidateIndex + direction + pages.length) % pages.length);
              }}
            >
              {candidate.title}
            </Button>
          ))}
        </div>
      ) : null}
      <div className="flex min-h-9 shrink-0 flex-wrap items-center gap-1">
        {states.length > 1 ? (
          <div
            // On a phone the state takes a row of its own, above the page controls.
            className={cn("flex min-w-0 flex-1 items-center gap-0.5", phone && "basis-full")}
            role="group"
            aria-label={gt`States`}
          >
            <Button
              size="icon-sm"
              variant="ghost-muted"
              data-zen-mock-action="state-previous"
              aria-label={gt`Previous state`}
              title={gt`Show the previous state ([)`}
              onClick={() => stepState(-1)}
            >
              <ChevronLeftIcon />
            </Button>
            <Menu>
              <MenuTrigger
                render={
                  <Button
                    size="sm"
                    variant="ghost"
                    className={cn("min-w-0 shrink justify-start", phone && "flex-1")}
                    title={gt`Show all ${{ count: states.length }} states of this page`}
                  />
                }
              >
                <span className="font-medium tabular-nums">{currentState?.id ?? ""}</span>
                <span className="min-w-0 truncate text-muted-foreground">
                  {currentState?.title ?? ""}
                </span>
                <ChevronDownIcon />
              </MenuTrigger>
              <MenuPopup align="start" className="max-h-[min(28rem,70vh)]">
                <MenuRadioGroup
                  value={currentState?.id ?? ""}
                  onValueChange={(id) => showState(String(id))}
                >
                  {stateGroups.map((group) => (
                    <MenuGroup key={group.states[0]!.id}>
                      {group.label ? <MenuGroupLabel>{group.label}</MenuGroupLabel> : null}
                      {group.states.map((state) => (
                        <MenuRadioItem key={state.id} value={state.id} closeOnClick>
                          <span className="font-medium tabular-nums">{state.id}</span>
                          <span className="text-muted-foreground">{state.title}</span>
                        </MenuRadioItem>
                      ))}
                    </MenuGroup>
                  ))}
                </MenuRadioGroup>
              </MenuPopup>
            </Menu>
            <Button
              size="icon-sm"
              variant="ghost-muted"
              data-zen-mock-action="state-next"
              aria-label={gt`Next state`}
              title={gt`Show the next state (])`}
              onClick={() => stepState(1)}
            >
              <ChevronRightIcon />
            </Button>
          </div>
        ) : linked && pages.length > 1 ? (
          <div className="flex-1" />
        ) : (
          <span className="min-w-0 flex-1 truncate px-1 text-sm text-muted-foreground">
            {page.title}
          </span>
        )}
        {phone ? null : (
          <Button
            size="icon-sm"
            variant="ghost-muted"
            data-zen-mock-action="zoom-out"
            aria-label={gt`Zoom out`}
            title={gt`Zoom out (−)`}
            onClick={() => zoomTo(view.zoom / 1.25)}
          >
            <ZoomOutIcon />
          </Button>
        )}
        <Button
          size="sm"
          variant="ghost-muted"
          data-zen-mock-action="fit"
          className="min-w-13"
          title={view.zoom === 1 ? gt`Zoomed to fit` : gt`Zoom to fit (0)`}
          onClick={() => zoomTo(1)}
        >
          <span className="tabular-nums">{percent} %</span>
        </Button>
        {phone ? null : (
          <Button
            size="icon-sm"
            variant="ghost-muted"
            data-zen-mock-action="zoom-in"
            aria-label={gt`Zoom in`}
            title={gt`Zoom in (+)`}
            onClick={() => zoomTo(view.zoom * 1.25)}
          >
            <ZoomInIcon />
          </Button>
        )}
        <Button
          size="icon-sm"
          variant="ghost-muted"
          data-zen-mock-action="hand"
          aria-pressed={view.hand}
          data-pressed={view.hand ? "" : undefined}
          aria-label={view.hand ? gt`Back to using the page` : gt`Drag to move the page`}
          title={view.hand ? gt`Back to using the page (H)` : gt`Drag to move the page (H)`}
          onClick={() => setView((current) => ({ ...current, hand: !current.hand }))}
        >
          <HandIcon />
        </Button>
        {pinKey !== null ? (
          <Button
            size="icon-sm"
            variant="ghost-muted"
            className="relative"
            data-zen-mock-action="pin"
            aria-pressed={pinMode}
            data-pressed={pinMode ? "" : undefined}
            aria-label={
              pinMode
                ? pins.length > 0
                  ? gt`Stop pinning notes, ${{ count: pins.length }} pinned`
                  : gt`Stop pinning notes`
                : pins.length > 0
                  ? gt`Pin notes on the page, ${{ count: pins.length }} pinned`
                  : gt`Pin notes on the page`
            }
            title={
              pinMode ? gt`Stop pinning notes (P)` : gt`Pin notes: click a spot on the page (P)`
            }
            onClick={() => dispatchZen({ type: "pin-mode", on: !pinMode })}
          >
            <MapPinIcon />
            {pins.length > 0 ? (
              <span
                aria-hidden
                className="absolute top-0 end-0 min-w-4 rounded-full bg-warning-surface px-1 text-center text-xs leading-4 font-medium text-warning-foreground tabular-nums ring-1 ring-warning/40"
              >
                {pins.length}
              </span>
            ) : null}
          </Button>
        ) : null}
        <Button
          size="icon-sm"
          variant="ghost-muted"
          data-zen-mock-action="full"
          aria-label={full ? gt`Leave full screen` : gt`Full screen`}
          title={full ? gt`Leave full screen (Esc)` : gt`Full screen (F)`}
          onClick={() => onFullChange(!full)}
        >
          {full ? <Minimize2Icon /> : <Maximize2Icon />}
        </Button>
      </div>
      <div
        ref={observeStage}
        className="relative min-h-0 flex-1 overflow-auto rounded-xl bg-black/40 [scrollbar-width:thin]"
        onWheel={(event) => {
          if (!event.ctrlKey && !event.metaKey) return;
          event.preventDefault();
          zoomTo(view.zoom * Math.exp(-event.deltaY * 0.0025));
        }}
      >
        <div className="grid min-h-full w-max min-w-full place-items-center">
          <div
            className="relative overflow-hidden bg-black"
            style={{ width: layoutWidth * scale, height: layoutHeight * scale }}
          >
            <ZenPageFrame
              key={pageKey}
              environmentId={environmentId}
              threadRef={threadRef}
              page={page}
              width={layoutWidth}
              height={layoutHeight}
              scale={scale}
              frameRef={frameRef}
              onLoaded={syncPins}
              onMockStates={(next) =>
                setStatesByPage((current) => ({ ...current, [pageKey]: next }))
              }
              onMockPin={pinKey === null ? undefined : onPin}
              onEscape={() => onFullChange(false)}
            />
            {view.hand ? (
              <div
                className="absolute inset-0 cursor-grab touch-none active:cursor-grabbing"
                onPointerDown={(event) => {
                  event.currentTarget.setPointerCapture(event.pointerId);
                  pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
                  if (pointers.current.size === 2) {
                    const [a, b] = [...pointers.current.values()];
                    pinch.current = {
                      distance: Math.hypot(a!.x - b!.x, a!.y - b!.y),
                      zoom: view.zoom,
                    };
                  }
                }}
                onPointerMove={(event) => {
                  const last = pointers.current.get(event.pointerId);
                  if (!last) return;
                  pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
                  if (pointers.current.size === 2 && pinch.current) {
                    const [a, b] = [...pointers.current.values()];
                    zoomTo(
                      (pinch.current.zoom * Math.hypot(a!.x - b!.x, a!.y - b!.y)) /
                        pinch.current.distance,
                    );
                    return;
                  }
                  const box = stageRef.current;
                  if (!box) return;
                  box.scrollLeft -= event.clientX - last.x;
                  box.scrollTop -= event.clientY - last.y;
                }}
                onPointerUp={(event) => {
                  pointers.current.delete(event.pointerId);
                  if (pointers.current.size < 2) pinch.current = null;
                }}
                onPointerCancel={(event) => {
                  pointers.current.delete(event.pointerId);
                  if (pointers.current.size < 2) pinch.current = null;
                }}
              />
            ) : null}
          </div>
        </div>
      </div>
      {!linked || footer ? (
        <div className="flex min-h-12 shrink-0 flex-wrap items-center gap-2.5">
          {pages.length > 1 && !linked ? (
            <div className="flex items-center" role="group" aria-label={gt`Pages`}>
              <Button
                size="icon-sm"
                variant="ghost-muted"
                data-zen-mock-action="previous"
                aria-label={gt`Previous page`}
                title={gt`Show the previous page (←)`}
                onClick={() => flip(-1)}
              >
                <ChevronLeftIcon />
              </Button>
              {pages.map((candidate, candidateIndex) => (
                <SharedTooltipTrigger
                  key={mockPageKey(candidate)}
                  label={gt`Show page ${{ number: candidateIndex + 1 }}: ${{ title: candidate.title }}`}
                  render={
                    <button
                      type="button"
                      aria-current={candidateIndex === index}
                      aria-label={gt`Page ${{ number: candidateIndex + 1 }}: ${{ title: candidate.title }}`}
                      onClick={() => onIndexChange(candidateIndex)}
                      className="grid h-8 place-items-center px-0.75"
                    />
                  }
                >
                  <i
                    className={cn(
                      "block h-1 rounded-full transition-[width,background-color] duration-200",
                      candidateIndex === index ? "w-7 bg-foreground" : "w-3.5 bg-foreground/30",
                    )}
                  />
                </SharedTooltipTrigger>
              ))}
              <Button
                size="icon-sm"
                variant="ghost-muted"
                data-zen-mock-action="next"
                aria-label={gt`Next page`}
                title={gt`Show the next page (→)`}
                onClick={() => flip(1)}
              >
                <ChevronRightIcon />
              </Button>
            </div>
          ) : null}
          {states.length > 1 ? (
            <span className="min-w-0 truncate text-sm text-muted-foreground">{page.title}</span>
          ) : null}
          {footer}
        </div>
      ) : null}
    </div>
  );
}

/** One page, its address minted once; a failure to load says so and offers to try again. */
function ZenPageFrame({
  environmentId,
  threadRef,
  page,
  width,
  height,
  scale,
  frameRef,
  onLoaded,
  onMockStates,
  onMockPin,
  onEscape,
}: {
  environmentId: EnvironmentId;
  threadRef: ScopedThreadRef;
  page: ZenMockPage;
  width: number;
  height: number;
  scale: number;
  frameRef: RefObject<HTMLIFrameElement | null>;
  onLoaded: () => void;
  onMockStates: (states: ZenPageStates) => void;
  onMockPin: ((event: HtmlRenderMockPinEvent) => void) | undefined;
  onEscape: () => void;
}) {
  const gt = useGT();
  const linked = "path" in page;
  const resource = linked
    ? workspaceAssetResource({
        kind: "workspace-file",
        threadRef,
        draft: false,
        workspaceRoot: page.workspaceRoot,
        absolutePath: page.path,
      })
    : {
        _tag: "attachment" as const,
        attachmentId: page.attachmentId,
        fileName: htmlRenderFileName(page.title),
        mimeType: "text/html",
        disposition: "inline" as const,
      };
  const [src, setSrc] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const assetUrl = useLongLivedAssetUrl(src === null ? environmentId : null, resource);
  if (src === null && assetUrl._tag === "Success") setSrc(assetUrl.url);
  const refresh = useAssetUrlRefresh(environmentId, resource);
  const [loaded, setLoaded] = useState(false);
  const failed = src === null && assetUrl._tag === "Failure";
  const mockReadFailed = linked && failed && assetUrl.reason !== "missing-file-access";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- report transitions into a failed linked-file read
  useEffect(() => {
    if (mockReadFailed) {
      reportClientError(
        {
          kind: "zen-mock-open",
          level: "warning",
          // oxlint-disable-next-line t3code/no-untranslated-copy -- diagnostic intake message
          message: "Zen could not open the linked mock",
        },
        environmentId,
      );
    }
  }, [mockReadFailed, environmentId]);
  return (
    <>
      {src !== null ? (
        <div
          className="absolute start-0 top-0 origin-top-left"
          style={{ width, height, transform: `scale(${scale})` }}
          ref={(element) => {
            const frame = element?.querySelector("iframe") ?? null;
            frameRef.current = frame;
            if (!frame) return;
            const onLoad = () => {
              setLoaded(true);
              onLoaded();
            };
            frame.addEventListener("load", onLoad);
            return () => frame.removeEventListener("load", onLoad);
          }}
        >
          <HtmlRenderDocument
            key={attempt}
            src={
              linked ? `${src}${src.includes("?") ? "&" : "?"}${HTML_RENDER_FULLSCREEN_PARAM}` : src
            }
            title={page.title}
            threadRef={threadRef}
            className="block size-full bg-background"
            // Passing an Escape handler loads the frame at once: lazy frames stay blank in a
            // pane that is never scrolled into view.
            onUnhandledEscape={onEscape}
            onMockStates={onMockStates}
            onMockPin={onMockPin}
          />
        </div>
      ) : null}
      {failed ? (
        <div className="absolute inset-0 grid place-items-center p-6 text-center">
          <div className="flex flex-col items-center gap-3 text-sm text-muted-foreground">
            <T>
              Unable to load <Var>{page.title}</Var>
            </T>
            <Button
              variant="outline"
              size="sm"
              title={gt`Load the page again`}
              onClick={async () => {
                const url = await refresh().catch(() => null);
                if (url !== null) {
                  setLoaded(false);
                  setSrc(url);
                  setAttempt((value) => value + 1);
                }
              }}
            >
              <RotateCwIcon />
              <T>Try again</T>
            </Button>
          </div>
        </div>
      ) : !loaded ? (
        <div className="pointer-events-none absolute inset-0 grid place-items-center">
          <Spinner tone="muted" className="size-5" />
        </div>
      ) : null}
    </>
  );
}
