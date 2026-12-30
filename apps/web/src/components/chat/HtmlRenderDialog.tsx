import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  HTML_RENDER_COLUMN_WIDTH,
  VISUAL_ZOOM_METHOD,
  htmlRenderFitHeight,
  type HtmlRenderReference,
} from "@t3tools/shared/htmlRender";
import { useGT } from "gt-react";
import { MinusIcon, PlusIcon, XIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import type { AssistantCitationSourceAnchor } from "~/lib/assistantTextSelection";
import { useStableCallback } from "~/hooks/useStableCallback";
import { observeResize } from "~/lib/observeResize";
import { textDirection } from "~/textDirection";

import { HtmlRenderDocument } from "../files/BrowserDocumentFrame";
import { Button } from "../ui/button";
import { cn } from "~/lib/utils";
import { Dialog, DialogPopup, DialogTitle } from "../ui/dialog";

export function HtmlRenderDialog(props: {
  readonly onAskInSideChat?: ((text: string) => boolean) | undefined;
  readonly onCite?:
    | ((text: string, sourceAnchor?: AssistantCitationSourceAnchor) => boolean)
    | undefined;
  readonly src: string;
  readonly htmlRender: HtmlRenderReference;
  readonly threadRef?: ScopedThreadRef | undefined;
  readonly onComplete?: () => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const { title } = props.htmlRender;
  const [zoomable, setZoomable] = useState(false);
  const [zoom, setZoom] = useState(1);
  const previewRef = useRef<HTMLIFrameElement>(null);
  function changeZoom(scale: number) {
    if (zoomable) {
      previewRef.current?.contentWindow?.postMessage({ method: VISUAL_ZOOM_METHOD, scale }, "*");
    } else setZoom(scale);
  }
  const [width, setWidth] = useState(HTML_RENDER_COLUMN_WIDTH);
  // A callback ref, since the popup can mount after this component's first commit.
  const measureBox = (box: HTMLDivElement) => {
    setWidth(box.clientWidth);
    return observeResize(box, ([entry]) => {
      // Rounded like clientWidth, so the two writes agree at fractional widths.
      if (entry) setWidth(Math.round(entry.contentRect.width));
    });
  };
  const [contentHeight, setContentHeight] = useState<number>();
  const [box, setBox] = useState<HTMLDivElement | null>(null);
  const enteredFullscreen = useRef(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const { onClose } = props;
  const closing = useRef(false);
  const close = useStableCallback(() => {
    if (closing.current) return;
    closing.current = true;
    if (box && document.fullscreenElement === box) {
      void document.exitFullscreen().catch(() => undefined);
    }
    onClose();
  });
  // Expand is a real fullscreen: the card itself fills the screen where the
  // Fullscreen API is available, and the dialog becomes the fallback shell.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the state mirrors the browser's fullscreenchange event, which no render input holds
  useEffect(() => {
    if (!box || typeof box.requestFullscreen !== "function") return;
    if (!enteredFullscreen.current && !closing.current)
      box.requestFullscreen().then(
        () => {
          enteredFullscreen.current = true;
        },
        () => undefined,
      );
    const onChange = () => {
      const active = document.fullscreenElement === box;
      setIsFullscreen(active);
      // Leaving fullscreen by Esc closes the preview, like the dialog's own Esc.
      if (!active && enteredFullscreen.current) close();
    };
    document.addEventListener("fullscreenchange", onChange);
    return () => document.removeEventListener("fullscreenchange", onChange);
  }, [box, close]);
  // Older servers omit the gesture bridge. Keep layout zoom as their fallback.
  const height = htmlRenderFitHeight(props.htmlRender, width / zoom, contentHeight);
  return (
    <Dialog open onOpenChange={(open) => !open && close()}>
      <DialogPopup
        variant="media"
        showCloseButton={false}
        bottomStickOnMobile={false}
        className="row-start-1"
        initialFocus={previewRef}
      >
        <DialogTitle className="sr-only">{gt`Expanded ${{ title }} preview`}</DialogTitle>
        <div
          ref={setBox}
          className={cn(
            "relative",
            isFullscreen ? "flex h-full w-full flex-col bg-background" : "w-[min(96vw,1600px)]",
          )}
        >
          <Button
            aria-label={gt`Close`}
            size="icon-xs"
            variant="media-close"
            className={cn("absolute right-0 z-20", isFullscreen ? "top-2" : "-top-10")}
            onClick={close}
          >
            <XIcon />
          </Button>
          {/* Keep the measured width fixed when a page reflows just enough to toggle the scrollbar. */}
          <div
            className={cn(
              "scrollbar-gutter-stable overflow-y-auto overscroll-contain bg-background",
              isFullscreen
                ? "min-h-0 flex-1 p-4"
                : "max-h-[calc(100dvh-8rem)] rounded-lg p-4 shadow-2xl ring-1 ring-border/70",
            )}
          >
            <div
              ref={measureBox}
              className={
                zoomable ? (isFullscreen ? "h-full" : "h-[calc(100dvh-10rem)]") : undefined
              }
            >
              <div className="relative h-full" style={zoomable ? undefined : { zoom, height }}>
                <HtmlRenderDocument
                  zoomable="visual"
                  onZoom={(value) => {
                    setZoomable(true);
                    setZoom(value);
                  }}
                  key={props.src}
                  frameRef={previewRef}
                  src={props.src}
                  title={title}
                  threadRef={props.threadRef}
                  className="block size-full outline-none"
                  awaitingHeight={!zoomable && contentHeight === undefined}
                  onContentHeight={(height) => {
                    if (!zoomable) setContentHeight(height);
                  }}
                  {...(props.onComplete ? { onComplete: props.onComplete } : {})}
                  onCite={props.onCite}
                  onAskInSideChat={props.onAskInSideChat}
                  onSelectionHandled={close}
                  onUnhandledEscape={close}
                />
              </div>
            </div>
          </div>
          <div
            className={cn(
              "flex min-w-0 items-center justify-center gap-3 text-xs",
              isFullscreen ? "border-t px-4 py-2 text-foreground/70" : "mt-2 text-white/80",
            )}
          >
            <span className="truncate" dir={textDirection(title)}>
              {title}
            </span>
            <div className="flex shrink-0 items-center gap-1">
              <Button
                aria-label={gt`Zoom out`}
                size="icon-sm"
                variant="overlay"
                disabled={zoom === 0.5}
                onClick={() => changeZoom(zoom - 0.25)}
              >
                <MinusIcon />
              </Button>
              <Button
                aria-label={gt`Reset zoom`}
                size="sm"
                variant="overlay"
                onClick={() => changeZoom(1)}
              >
                {Math.round(zoom * 100)}%
              </Button>
              <Button
                aria-label={gt`Zoom in`}
                size="icon-sm"
                variant="overlay"
                disabled={zoom === (zoomable ? 5 : 2)}
                onClick={() => changeZoom(zoom + 0.25)}
              >
                <PlusIcon />
              </Button>
            </div>
          </div>
        </div>
      </DialogPopup>
    </Dialog>
  );
}
