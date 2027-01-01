import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import { imageMimeType } from "@t3tools/shared/image";
import type { FilePreviewItem } from "../../components/ui/FilePreviewModal.types";
import { remoteAttachmentImageSource } from "../../lib/filePreviewGallery";
import { markdownImageSources } from "../../lib/markdownImageSources";
import { resolveMarkdownMediaPreview } from "../../lib/markdownMedia";

export function messageImageGallery(
  message: {
    readonly linkedSender?: ScopedThreadRef;
    readonly text: string;
    readonly attachments?: readonly ChatAttachment[];
  },
  context: {
    environmentId: EnvironmentId;
    threadId: ThreadId;
    workspaceRoot: string | null | undefined;
  },
): FilePreviewItem[] {
  const images: FilePreviewItem[] = [];
  for (const attachment of message.attachments ?? []) {
    if (attachment.type !== "image" && imageMimeType(attachment) === null) continue;
    images.push(remoteAttachmentImageSource(context.environmentId, attachment.id, attachment));
  }
  // Uploaded attachments live with the message. Markdown paths belong to its sender.
  const source = message.linkedSender
    ? { ...message.linkedSender, workspaceRoot: undefined }
    : context;
  for (const href of markdownImageSources(message.text)) {
    const preview = resolveMarkdownMediaPreview(href, { ...source, imageEmbed: true });
    if (preview?.kind === "image") images.push(preview.source);
  }
  return images;
}
