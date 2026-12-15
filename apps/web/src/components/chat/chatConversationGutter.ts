import type { ChatCanvasContext } from "./ChatCanvasContext";
import type { ContextType } from "react";

const GUTTER_GAP = 12;
const MIN_PRESENTATION_WIDTH = 112;
const MAX_PRESENTATION_WIDTH = 152;
const PRESENTATION_HEIGHT = 184;

export function conversationGutter(canvas: ContextType<typeof ChatCanvasContext>) {
  if (!canvas || canvas.container.height < PRESENTATION_HEIGHT + GUTTER_GAP * 2) return null;

  const { chat, htmlPreview, frame } = canvas.layout;
  const left = Math.max(chat.left + chat.width, htmlPreview.left + htmlPreview.width) + GUTTER_GAP;
  const top = Math.floor((canvas.container.height - PRESENTATION_HEIGHT) / 2);
  const details = canvas.detailsCardPlacement;
  const rightEdge = Math.min(canvas.container.width, details?.x ?? canvas.container.width);
  const previewCrossesVoice =
    frame && frame.y < top + PRESENTATION_HEIGHT && frame.y + frame.height > top;
  const right = Math.min(rightEdge, previewCrossesVoice ? frame.x : rightEdge) - GUTTER_GAP;
  const width = Math.min(right - left, MAX_PRESENTATION_WIDTH);
  if (width < MIN_PRESENTATION_WIDTH) return null;

  return { left: left + Math.floor((right - left - width) / 2), top, width };
}
