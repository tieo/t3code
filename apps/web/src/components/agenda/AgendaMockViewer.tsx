import type { AgendaOptionV3 } from "@t3tools/client-runtime/state/agenda-v3";
import {
  htmlRenderFileName,
  htmlRenderMockShowStateMessage,
  type HtmlRenderMockState,
} from "@t3tools/shared/htmlRender";
import { useGT } from "gt-react";
import {
  CheckIcon,
  ChevronDownIcon,
  CircleIcon,
  Columns2Icon,
  HandIcon,
  Maximize2Icon,
  RotateCwIcon,
  XIcon,
  ZoomInIcon,
  ZoomOutIcon,
} from "lucide-react";
import { useRef, useState, type ReactNode, type RefObject } from "react";
import { useAssetUrlRefresh } from "~/assets/assetUrls";
import { useLongLivedAssetUrl } from "~/assets/longLivedAssetUrls";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { HtmlRenderDocument } from "../files/BrowserDocumentFrame";
import { Button } from "../ui/button";
import { Menu, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "../ui/menu";
import { Spinner } from "../ui/spinner";
import { Tip } from "./Tip";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

export type PageStates = {
  readonly states: ReadonlyArray<HtmlRenderMockState>;
  readonly current: string | null;
};

const LAYOUT_WIDTH = 1440;
const LAYOUT_HEIGHT = 900;
const MIN_ZOOM = 0.5;
const MAX_ZOOM = 4;
const STEP = 0.25;

type ReadyMock = Extract<AgendaOptionV3["mock"], { state: "ready" }>;

function MockPage({
  environmentId,
  threadRef,
  mock,
  scale,
  interactive,
  onStates,
}: {
  environmentId: EnvironmentId;
  threadRef: ScopedThreadRef;
  mock: ReadyMock;
  scale: number;
  interactive: boolean;
  onStates: (frame: React.RefObject<HTMLIFrameElement | null>, states: PageStates) => void;
}) {
  const gt = useGT();
  const resource = {
    _tag: "attachment" as const,
    attachmentId: mock.attachmentId,
    fileName: htmlRenderFileName(mock.title),
    mimeType: "text/html",
    disposition: "inline" as const,
  };
  const [src, setSrc] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const asset = useLongLivedAssetUrl(src === null ? environmentId : null, resource);
  if (src === null && asset._tag === "Success") setSrc(asset.url);
  const refresh = useAssetUrlRefresh(environmentId, resource);
  const failed = src === null && asset._tag === "Failure";
  return (
    <>
      {src !== null ? (
        <div
          className="absolute start-0 top-0 origin-top-left"
          style={{ width: LAYOUT_WIDTH, height: LAYOUT_HEIGHT, transform: `scale(${scale})` }}
        >
          <HtmlRenderDocument
            key={attempt}
            src={src}
            title={mock.title}
            threadRef={threadRef}
            frameRef={frameRef}
            className={cn("block size-full bg-background", !interactive && "pointer-events-none")}
            onUnhandledEscape={() => undefined}
            onMockStates={(next) => onStates(frameRef, next)}
          />
        </div>
      ) : null}
      {failed ? (
        <MockStatus
          reason={gt`Unable to load ${{ title: mock.title }}`}
          onRetry={async () => {
            const url = await refresh().catch(() => null);
            if (url !== null) {
              setSrc(url);
              setAttempt((value) => value + 1);
            }
          }}
        />
      ) : src === null ? (
        <div className="absolute inset-0 grid place-items-center">
          <Spinner tone="muted" className="size-5" />
        </div>
      ) : null}
    </>
  );
}

function MockStatus({
  reason,
  onRetry,
  busy = false,
}: {
  reason: string;
  onRetry: () => void;
  busy?: boolean;
}) {
  const gt = useGT();
  return (
    <div
      data-agenda-mock-missing=""
      role="status"
      className="absolute inset-0 grid place-items-center p-4 text-center"
    >
      <div className="flex flex-col items-center gap-3 text-sm text-muted-foreground">
        <span className="[overflow-wrap:anywhere]">{reason}</span>
        <Button size="sm" variant="outline" disabled={busy} aria-busy={busy} onClick={onRetry}>
          <RotateCwIcon />
          {gt`Retry`}
        </Button>
      </div>
    </div>
  );
}

type PaneProps = {
  environmentId: EnvironmentId;
  threadRef: ScopedThreadRef;
  options: readonly AgendaOptionV3[];
  option: AgendaOptionV3;
  pickedId: string | null;
  full: boolean;
  /** Compare columns choose their option here; a single pane shows no select. */
  onChoose: ((id: string) => void) | null;
  onPick: (id: string) => void;
  onFull: ((full: boolean) => void) | null;
  onRetry: (id: string) => void;
  retrying: string | null;
};

/** One option's mock at a readable scale, zoomed 50 to 400 %, with its Pick control and its own states. */
function ViewerPane({
  environmentId,
  threadRef,
  options,
  option,
  pickedId,
  full,
  onChoose,
  onPick,
  onFull,
  onRetry,
  retrying,
}: PaneProps) {
  const gt = useGT();
  const [stage, setStage] = useState({ width: 0, height: 0 });
  const [zoom, setZoom] = useState<number | null>(null);
  const [hand, setHand] = useState(true);
  const [pageStates, setPageStates] = useState<{
    readonly frame: RefObject<HTMLIFrameElement | null>;
    readonly value: PageStates;
  } | null>(null);
  const box = useRef<HTMLDivElement | null>(null);
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const pinch = useRef<{ distance: number; scale: number } | null>(null);
  const observe = (element: HTMLDivElement) => {
    box.current = element;
    setStage({ width: element.clientWidth, height: element.clientHeight });
    return observeResize(element, ([entry]) => {
      if (entry) setStage({ width: entry.contentRect.width, height: entry.contentRect.height });
    });
  };
  const fit = stage.width > 0 ? Math.min(1, stage.width / LAYOUT_WIDTH) : 0.3;
  const scale = zoom ?? fit;
  const zoomTo = (next: number) => setZoom(Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, next)));
  const step = (direction: 1 | -1) => zoomTo(Math.round(scale / STEP) * STEP + direction * STEP);
  const picked = pickedId === option.id;
  const mock = option.mock;
  const states = pageStates?.value.states ?? [];
  const currentState = states.find((state) => state.id === pageStates?.value.current) ?? null;
  const showState = (id: string) =>
    pageStates?.frame.current?.contentWindow?.postMessage(htmlRenderMockShowStateMessage(id), "*");
  return (
    <div
      data-agenda-pane={option.id}
      className="flex min-h-0 min-w-0 flex-1 flex-col"
      onKeyDown={(event) => {
        if (event.target instanceof HTMLElement && event.target.closest("textarea,input")) return;
        if (event.key === "+" || event.key === "=") step(1);
        else if (event.key === "-") step(-1);
        else if (event.key === "0") setZoom(null);
      }}
    >
      <div className="flex min-h-11 shrink-0 flex-wrap items-center gap-1 border-b px-2">
        {onChoose ? (
          <Menu>
            <MenuTrigger render={<Button size="sm" variant="outline" className="min-w-0 shrink" />}>
              <span className="min-w-0 truncate">{option.label}</span>
              <ChevronDownIcon />
            </MenuTrigger>
            <MenuPopup align="start">
              <MenuRadioGroup value={option.id} onValueChange={(id) => onChoose(String(id))}>
                {options.map((candidate) => (
                  <MenuRadioItem key={candidate.id} closeOnClick value={candidate.id}>
                    {candidate.label}
                  </MenuRadioItem>
                ))}
              </MenuRadioGroup>
            </MenuPopup>
          </Menu>
        ) : null}
        <Button
          size="sm"
          variant={picked ? "secondary" : "ghost"}
          aria-pressed={picked}
          className="min-w-0 shrink"
          onClick={() => onPick(option.id)}
        >
          {picked ? <CheckIcon className="text-success-foreground" /> : <CircleIcon />}
          <span className="min-w-0 truncate">{onChoose ? gt`Pick` : option.label}</span>
        </Button>
        {states.length > 1 ? (
          <Menu>
            <MenuTrigger render={<Button size="sm" variant="ghost" className="min-w-0 shrink" />}>
              <span className="tabular-nums">{currentState?.id ?? ""}</span>
              <span className="min-w-0 truncate text-muted-foreground">
                {currentState?.title ?? gt`States`}
              </span>
              <ChevronDownIcon />
            </MenuTrigger>
            <MenuPopup align="start" className="max-h-[min(28rem,70vh)]">
              <MenuRadioGroup
                value={currentState?.id ?? ""}
                onValueChange={(id) => showState(String(id))}
              >
                {states.map((state) => (
                  <MenuRadioItem key={state.id} closeOnClick value={state.id}>
                    <span className="tabular-nums">{state.id}</span>
                    <span className="text-muted-foreground">{state.title}</span>
                  </MenuRadioItem>
                ))}
              </MenuRadioGroup>
            </MenuPopup>
          </Menu>
        ) : null}
        <span className="flex-1" />
        <Button
          size="icon-sm"
          variant="ghost-muted"
          aria-label={gt`Zoom out`}
          disabled={scale <= MIN_ZOOM}
          onClick={() => step(-1)}
        >
          <ZoomOutIcon />
        </Button>
        <Tip label={zoom === null ? gt`Fill the stage` : gt`Zoom to fit`}>
          <Button
            size="sm"
            variant="ghost-muted"
            className="min-w-13"
            onClick={() => setZoom(zoom === null ? 1 : null)}
          >
            <span className="tabular-nums">{Math.round(scale * 100)} %</span>
          </Button>
        </Tip>
        <Button
          size="icon-sm"
          variant="ghost-muted"
          aria-label={gt`Zoom in`}
          disabled={scale >= MAX_ZOOM}
          onClick={() => step(1)}
        >
          <ZoomInIcon />
        </Button>
        <Tip label={hand ? gt`Use the page itself` : gt`Drag to move the page`}>
          <Button
            size="icon-sm"
            variant="ghost-muted"
            aria-pressed={!hand}
            aria-label={hand ? gt`Use the page` : gt`Drag to move the page`}
            onClick={() => setHand(!hand)}
          >
            <HandIcon />
          </Button>
        </Tip>
        {onFull && !full ? (
          <Button
            size="icon-sm"
            variant="ghost-muted"
            aria-label={gt`Full screen`}
            onClick={() => onFull(true)}
          >
            <Maximize2Icon />
          </Button>
        ) : null}
      </div>
      <div
        ref={observe}
        className="relative min-h-0 flex-1 overflow-auto bg-muted/40 [scrollbar-width:thin]"
        onWheel={(event) => {
          if (!event.ctrlKey && !event.metaKey) return;
          event.preventDefault();
          zoomTo(scale * Math.exp(-event.deltaY * 0.0025));
        }}
      >
        <div
          className="relative"
          style={{ width: LAYOUT_WIDTH * scale, height: LAYOUT_HEIGHT * scale }}
        >
          {mock.state === "ready" ? (
            <MockPage
              key={mock.attachmentId}
              environmentId={environmentId}
              threadRef={threadRef}
              mock={mock}
              scale={scale}
              interactive={!hand}
              onStates={(frame, value) => setPageStates({ frame, value })}
            />
          ) : mock.state === "missing" ? (
            <MockStatus
              reason={mock.reason}
              busy={retrying === option.id}
              onRetry={() => onRetry(option.id)}
            />
          ) : (
            <div className="absolute inset-0 grid place-items-center">
              {mock.state === "loading" ? <Spinner tone="muted" className="size-5" /> : null}
            </div>
          )}
          {hand && mock.state === "ready" ? (
            <div
              className="absolute inset-0 cursor-grab touch-none active:cursor-grabbing"
              onPointerDown={(event) => {
                event.currentTarget.setPointerCapture(event.pointerId);
                pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
                if (pointers.current.size === 2) {
                  const [a, b] = [...pointers.current.values()];
                  pinch.current = { distance: Math.hypot(a!.x - b!.x, a!.y - b!.y), scale };
                }
              }}
              onPointerMove={(event) => {
                const last = pointers.current.get(event.pointerId);
                if (!last) return;
                pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
                if (pointers.current.size === 2 && pinch.current) {
                  const [a, b] = [...pointers.current.values()];
                  zoomTo(
                    (pinch.current.scale * Math.hypot(a!.x - b!.x, a!.y - b!.y)) /
                      pinch.current.distance,
                  );
                  return;
                }
                if (!box.current) return;
                box.current.scrollLeft -= event.clientX - last.x;
                box.current.scrollTop -= event.clientY - last.y;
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
  );
}

/**
 * The decision's mocks. Inline it is the phone stage; with `span` it covers the workspace from the
 * window edge to the dock, with the other options as a film below and Compare for two side by side.
 * Opening or switching an option never picks.
 */
export function AgendaMockViewer({
  environmentId,
  threadRef,
  options,
  shownId,
  pickedId,
  full,
  span,
  footer,
  retrying,
  onShow,
  onPick,
  onFull,
  onClose,
  onRetry,
}: {
  environmentId: EnvironmentId;
  threadRef: ScopedThreadRef;
  options: readonly AgendaOptionV3[];
  shownId: string;
  pickedId: string | null;
  full: boolean;
  span: boolean;
  /** The dock, so Send stays reachable in full screen. */
  footer?: ReactNode;
  retrying: string | null;
  onShow: (id: string) => void;
  onPick: (id: string) => void;
  onFull: (full: boolean) => void;
  onClose: (() => void) | null;
  onRetry: (id: string) => void;
}) {
  const gt = useGT();
  const option = options.find((o) => o.id === shownId) ?? options[0]!;
  const [compareWith, setCompareWith] = useState<string | null>(null);
  const second = compareWith === null ? null : (options.find((o) => o.id === compareWith) ?? null);
  const startCompare = () => {
    const other = options.find((o) => o.id !== option.id);
    if (other) setCompareWith(other.id);
  };
  const pane = (shown: AgendaOptionV3, choose: ((id: string) => void) | null) => (
    <ViewerPane
      key={shown.id}
      environmentId={environmentId}
      threadRef={threadRef}
      options={options}
      option={shown}
      pickedId={pickedId}
      full={full}
      onChoose={choose}
      onPick={onPick}
      onFull={span || full ? null : onFull}
      onRetry={onRetry}
      retrying={retrying}
    />
  );
  return (
    <div
      data-agenda-viewer={full ? "full" : span ? "span" : "stage"}
      tabIndex={-1}
      className={cn(
        "flex min-w-0 flex-1 flex-col bg-background",
        !full && !span && "min-h-96",
        (full || span) && "min-h-0",
        full && "fixed inset-0 z-60",
        span && !full && "fixed inset-y-0 start-0 end-(--agenda-width) z-50 border-e",
      )}
      onKeyDown={(event) => {
        if (event.target instanceof HTMLElement && event.target.closest("textarea,input")) return;
        if (event.key === "Escape") {
          event.stopPropagation();
          if (full) onFull(false);
          else if (compareWith !== null) setCompareWith(null);
          else if (onClose) onClose();
        } else if (event.key.toLowerCase() === "f") onFull(!full);
        else if (event.key.toLowerCase() === "c" && options.length > 1) {
          if (compareWith === null) startCompare();
          else setCompareWith(null);
        } else if (/^[1-9]$/.test(event.key) && options[Number(event.key) - 1]) {
          onShow(options[Number(event.key) - 1]!.id);
        }
      }}
    >
      {full || span ? (
        <div className="flex shrink-0 items-center gap-1 border-b px-2 py-1">
          {full ? (
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={gt`Close`}
              onClick={() => onFull(false)}
            >
              <XIcon />
            </Button>
          ) : null}
          <div
            role="group"
            aria-label={gt`Options`}
            className="flex min-w-0 flex-1 gap-1 overflow-x-auto"
          >
            {options.map((candidate, index) => (
              <Button
                key={candidate.id}
                size="sm"
                variant={candidate.id === option.id ? "outline" : "ghost-muted"}
                aria-pressed={candidate.id === option.id}
                className="shrink-0"
                onClick={() => onShow(candidate.id)}
              >
                <span className="tabular-nums">{index + 1}</span>
                {candidate.label}
              </Button>
            ))}
          </div>
          {options.length > 1 ? (
            <Button
              size="sm"
              variant={compareWith === null ? "ghost-muted" : "secondary"}
              aria-pressed={compareWith !== null}
              onClick={() => (compareWith === null ? startCompare() : setCompareWith(null))}
            >
              <Columns2Icon />
              {gt`Compare`}
            </Button>
          ) : null}
          {span && !full ? (
            <Button
              size="icon-sm"
              variant="ghost-muted"
              aria-label={gt`Full screen`}
              onClick={() => onFull(true)}
            >
              <Maximize2Icon />
            </Button>
          ) : null}
          {onClose && !full ? (
            <Button size="icon-sm" variant="ghost" aria-label={gt`Close`} onClick={onClose}>
              <XIcon />
            </Button>
          ) : null}
        </div>
      ) : null}
      <div className="flex min-h-0 flex-1 divide-x">
        {pane(option, second ? (id) => onShow(id) : null)}
        {second ? pane(second, (id) => setCompareWith(id)) : null}
      </div>
      {span || full ? (
        <div
          className="flex shrink-0 gap-2 overflow-x-auto border-t px-2 py-1"
          aria-label={gt`Other options`}
        >
          {options
            .filter((o) => o.id !== option.id)
            .map((candidate) => (
              <Button
                key={candidate.id}
                size="sm"
                variant="outline"
                onClick={() => onShow(candidate.id)}
              >
                {candidate.label}
                {candidate.recommendation?.percent != null ? (
                  <span className="tabular-nums text-muted-foreground">
                    {candidate.recommendation.percent} %
                  </span>
                ) : null}
              </Button>
            ))}
        </div>
      ) : null}
      {full ? footer : null}
    </div>
  );
}
