import type { AgendaOptionV3 } from "@t3tools/client-runtime/state/agendaV3";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { htmlRenderFileName } from "@t3tools/shared/htmlRender";
import { useGT } from "gt-react";
import {
  CheckIcon,
  CircleIcon,
  HandIcon,
  Maximize2Icon,
  RotateCwIcon,
  XIcon,
  ZoomInIcon,
  ZoomOutIcon,
} from "lucide-react";
import { useRef, useState, type ReactNode } from "react";
import { useAssetUrlRefresh } from "~/assets/assetUrls";
import { useLongLivedAssetUrl } from "~/assets/longLivedAssetUrls";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { HtmlRenderDocument } from "../files/BrowserDocumentFrame";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { Tip } from "./Tip";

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
}: {
  environmentId: EnvironmentId;
  threadRef: ScopedThreadRef;
  mock: ReadyMock;
  scale: number;
  interactive: boolean;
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
            className={cn("block size-full bg-background", !interactive && "pointer-events-none")}
            onUnhandledEscape={() => undefined}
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

function MockStatus({ reason, onRetry }: { reason: string; onRetry: () => void }) {
  const gt = useGT();
  return (
    <div
      data-agenda-mock-missing=""
      role="status"
      className="absolute inset-0 grid place-items-center p-4 text-center"
    >
      <div className="flex flex-col items-center gap-3 text-sm text-muted-foreground">
        <span className="[overflow-wrap:anywhere]">{reason}</span>
        <Button size="sm" variant="outline" onClick={onRetry}>
          <RotateCwIcon />
          {gt`Retry`}
        </Button>
      </div>
    </div>
  );
}

/**
 * The option's mock at a readable scale, zoomed 50 to 400 %, with the Pick control inside it.
 * Opening or switching a state never picks.
 */
export function AgendaMockViewer({
  environmentId,
  threadRef,
  options,
  shownId,
  pickedId,
  full,
  footer,
  onShow,
  onPick,
  onFull,
  onRetry,
}: {
  environmentId: EnvironmentId;
  threadRef: ScopedThreadRef;
  options: readonly AgendaOptionV3[];
  shownId: string;
  pickedId: string | null;
  full: boolean;
  /** The dock, so Send stays reachable in full screen. */
  footer?: ReactNode;
  onShow: (id: string) => void;
  onPick: (id: string) => void;
  onFull: (full: boolean) => void;
  onRetry: (id: string) => void;
}) {
  const gt = useGT();
  const option = options.find((o) => o.id === shownId) ?? options[0]!;
  const [stage, setStage] = useState({ width: 0, height: 0 });
  const [zoom, setZoom] = useState<number | null>(null);
  const [hand, setHand] = useState(true);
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
  const index = options.indexOf(option);
  const picked = pickedId === option.id;
  const mock = option.mock;
  return (
    <div
      data-agenda-viewer={full ? "full" : "stage"}
      tabIndex={-1}
      className={cn(
        "flex min-h-0 min-w-0 flex-1 flex-col bg-background",
        full && "fixed inset-0 z-60",
      )}
      onKeyDown={(event) => {
        if (event.target instanceof HTMLElement && event.target.closest("textarea,input")) return;
        if (event.key === "Escape" && full) {
          event.stopPropagation();
          onFull(false);
        } else if (event.key === "+" || event.key === "=") step(1);
        else if (event.key === "-") step(-1);
        else if (event.key === "0") setZoom(null);
        else if (event.key.toLowerCase() === "f") onFull(!full);
        else if (/^[1-9]$/.test(event.key) && options[Number(event.key) - 1]) {
          onShow(options[Number(event.key) - 1]!.id);
        }
      }}
    >
      <div className="flex min-h-11 shrink-0 items-center gap-1 border-b px-2">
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
        <Button
          size="sm"
          variant={picked ? "secondary" : "ghost"}
          aria-pressed={picked}
          className="min-w-0 shrink"
          onClick={() => onPick(option.id)}
        >
          {picked ? <CheckIcon className="text-success-foreground" /> : <CircleIcon />}
          <span className="min-w-0 truncate">{option.label}</span>
        </Button>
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
        {full ? null : (
          <Button
            size="icon-sm"
            variant="ghost-muted"
            aria-label={gt`Full screen`}
            onClick={() => onFull(true)}
          >
            <Maximize2Icon />
          </Button>
        )}
      </div>
      {options.length > 1 && full ? (
        <div
          role="group"
          aria-label={gt`Options`}
          className="flex shrink-0 gap-1 overflow-x-auto border-b px-2 py-1"
        >
          {options.map((candidate, candidateIndex) => (
            <Button
              key={candidate.id}
              size="sm"
              variant={candidate.id === option.id ? "outline" : "ghost-muted"}
              aria-pressed={candidate.id === option.id}
              className="shrink-0"
              onClick={() => onShow(candidate.id)}
            >
              <span className="tabular-nums">{candidateIndex + 1}</span>
              {candidate.label}
            </Button>
          ))}
        </div>
      ) : null}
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
            />
          ) : mock.state === "missing" ? (
            <MockStatus reason={mock.reason} onRetry={() => onRetry(option.id)} />
          ) : (
            <div className="absolute inset-0 grid place-items-center">
              {mock.state === "loading" ? <Spinner tone="muted" className="size-5" /> : null}
            </div>
          )}
          {hand ? (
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
                // A drag past the page's edge by more than 70 px shows the next or previous option and never picks.
                const edge = box.current;
                const pastRight = edge.scrollLeft + edge.clientWidth >= edge.scrollWidth - 1;
                const pastLeft = edge.scrollLeft <= 0;
                const dx = event.clientX - last.x;
                if (Math.abs(dx) > 70 && ((dx < 0 && pastRight) || (dx > 0 && pastLeft))) {
                  const next = options[index + (dx < 0 ? 1 : -1)];
                  if (next) onShow(next.id);
                }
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
      {full ? footer : null}
    </div>
  );
}
