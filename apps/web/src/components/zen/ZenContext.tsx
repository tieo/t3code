import type { ClientInfoItem } from "@t3tools/client-runtime/state/info-items";
import {
  ArrowUpRightIcon,
  ChevronDownIcon,
  MessagesSquareIcon,
  PaperclipIcon,
  XIcon,
} from "lucide-react";
import { useAssetUrlState } from "~/assets/assetUrls";
import { useOpenItemUrl } from "../infoItems/InfoItemParts";
import { ZenMockPane, type LinkedMock } from "./ZenMockPane";
import { zenSourceContent, type ZenOverviewRow } from "@t3tools/client-runtime/state/zen-overview";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  CommandId,
  MessageId,
  getProviderAttachmentLimitError,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  PROVIDER_SEND_TURN_SUPPORTED_IMAGE_MIME_TYPES,
  isProviderSendTurnSupportedImageMimeType,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useId, useRef, useState } from "react";
import { cn, randomUUID } from "~/lib/utils";
import { useAssistantMessageText, useThreadVisibleTurnItems } from "~/state/entities";
import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { useComposerDraftStore, useComposerThreadDraft } from "~/composerDraftStore";
import { questionAttachmentDraftId } from "~/questionAttachments";
import {
  awaitAttachmentUploads,
  getUploadedAttachments,
  releaseAttachmentUpload,
  retryAttachmentUpload,
  startAttachmentUpload,
  readAttachmentUpload,
  refreshExpiredAttachmentUploads,
} from "~/lib/attachmentUploadQueue";
import { toastManager } from "../ui/toast";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";
import { useTextFieldSpeech, TextFieldSpeechControls } from "~/speech/useTextFieldSpeech";
import { readDecisionTurn, readLatestTurn } from "./zen.logic";
import { ZenWords } from "./ZenItemParts";
import { editZenDraft, sendZenDraft, useReading } from "./zenReading";

function SourceImage({
  row,
  name,
  attachmentId,
}: {
  row: ZenOverviewRow;
  name: string;
  attachmentId: string | null;
}) {
  const gt = useGT();
  const asset = useAssetUrlState(
    row.thread.environmentId,
    attachmentId ? { _tag: "attachment", attachmentId } : null,
  );
  const [failed, setFailed] = useState<string | null>(null);
  if (
    !attachmentId ||
    asset._tag === "Failure" ||
    (asset._tag === "Success" && failed === asset.url)
  )
    return <span>{gt`Image unavailable`}</span>;
  if (asset._tag === "Loading") return <progress aria-label={gt`Loading`} />;
  return (
    <a className="relative block" href={asset.url} target="_blank" rel="noreferrer">
      <img
        src={asset.url}
        alt={name}
        onError={() => setFailed(asset.url)}
        className="max-h-[32dvh] max-w-full rounded-lg object-contain"
      />
    </a>
  );
}

function SourceContent({ row, text }: { row: ZenOverviewRow; text: string }) {
  const { words, images } = zenSourceContent(text, row.top?.infoItem);
  return (
    <>
      <ZenWords text={words} threadRef={row.top?.subagent?.thread ?? row.thread} />
      {images.map(({ name, attachmentId }, index) => (
        <SourceImage
          key={JSON.stringify([attachmentId, index])}
          row={row}
          name={name}
          attachmentId={attachmentId}
        />
      ))}
    </>
  );
}

function SourceMessage({ row, id }: { row: ZenOverviewRow; id: string }) {
  const text = useAssistantMessageText(row.top?.subagent?.thread ?? row.thread, id);
  return text ? <ZenWords text={text} threadRef={row.top?.subagent?.thread ?? row.thread} /> : null;
}

export function ZenContext({ embedded, row }: { embedded: boolean; row: ZenOverviewRow }) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const items = useThreadVisibleTurnItems(row.top?.subagent?.thread ?? row.thread);
  const turn = readLatestTurn(items);
  const source = row.top?.sourceText;
  const extra = (!embedded && row.top?.text) || turn.userMessage || turn.messageItemIds.length;
  if (!source && !extra) return null;
  return (
    <section className={embedded ? "w-full" : "mx-auto w-full max-w-3xl px-5 py-2"}>
      {source ? (
        <blockquote
          className={
            embedded
              ? cn(
                  "mb-1 text-reading whitespace-pre-wrap text-muted-foreground wrap-anywhere",
                  !open && "line-clamp-3",
                )
              : "mb-2 max-h-24 overflow-y-auto wrap-anywhere text-sm whitespace-pre-wrap text-muted-foreground"
          }
        >
          <SourceContent row={row} text={source} />
        </blockquote>
      ) : null}
      <div className="flex items-center gap-2">
        <Button
          size="sm"
          variant="ghost-muted"
          data-zen-source=""
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >{gt`Source & context`}</Button>
      </div>
      {open ? (
        <div className="max-h-[45dvh] space-y-3 overflow-y-auto py-3 text-sm wrap-anywhere">
          {!embedded && row.top?.text ? (
            <blockquote className="whitespace-pre-wrap">{row.top.text}</blockquote>
          ) : null}
          {turn.userMessage && turn.userMessage.text !== source ? (
            <p className="whitespace-pre-wrap text-muted-foreground">{turn.userMessage.text}</p>
          ) : null}
          {turn.messageItemIds.map((id) => (
            <SourceMessage key={id} id={id} row={row} />
          ))}
        </div>
      ) : null}
    </section>
  );
}

export function ZenFollowUp({
  row,
  thread,
}: {
  row: ZenOverviewRow;
  thread: EnvironmentThreadShell;
}) {
  const gt = useGT();
  const key = "ask:" + row.key;
  const draft = useReading((state) => state.drafts[key]);
  const start = useOrchestrationCommand(threadEnvironment.startTurn);

  const locked = draft?.status === "sending";
  const reply = draft?.status === "sent" ? "" : (draft?.reply ?? "");
  const text = reply.trim();
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const target = questionAttachmentDraftId(thread.environmentId, thread.id, "zen", key);
  const { images } = useComposerThreadDraft(target);
  const ready = text.length > 0 || images.length > 0;
  const attach = (files: FileList) => {
    if (locked || !files.length) return;
    const incoming = Array.from(files, (file) => ({
      type: "image" as const,
      id: randomUUID(),
      file,
      name: file.name || "image",
      mimeType: file.type,
      sizeBytes: file.size,
    }));
    const rejected = incoming.find(
      (image) =>
        !isProviderSendTurnSupportedImageMimeType(image.mimeType) ||
        image.sizeBytes > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES ||
        !image.sizeBytes,
    );
    const problem = getProviderAttachmentLimitError([...images, ...incoming]);
    if (rejected || problem) {
      toastManager.add({
        type: "error",
        title: gt`Failed`,
        description: problem ?? rejected?.name,
      });
      return;
    }
    useComposerDraftStore.getState().addImages(
      target,
      incoming.map((image) => ({ ...image, previewUrl: URL.createObjectURL(image.file) })),
    );
    textareaRef.current?.focus();
  };
  const onTextChange = (value: string) => editZenDraft(key, { reply: value, status: undefined });
  const speech = useTextFieldSpeech({
    environmentId: thread.environmentId,
    projectId: thread.projectId,
    ownerKey: key,
    text: reply,
    textareaRef,
    onTextChange,
    disabled: locked,
    offerSetup: true,
  });
  return (
    <form
      className="flex min-w-0 flex-1 flex-wrap items-center gap-1"
      onDragOver={(event) => {
        if (event.dataTransfer.types.includes("Files")) event.preventDefault();
      }}
      onDrop={(event) => {
        if (event.dataTransfer.files.length) {
          event.preventDefault();
          attach(event.dataTransfer.files);
        }
      }}
      onSubmit={(event) => {
        event.preventDefault();
        if (!ready || speech.blocksSubmission || locked || draft?.status === "sent") return;
        void sendZenDraft(key, async () => {
          const environmentId = thread.environmentId;
          for (const image of images) {
            const upload = readAttachmentUpload(image.id);
            const submit =
              upload?.status === "failed" ? retryAttachmentUpload : startAttachmentUpload;
            submit({ environmentId, image, draftTarget: target });
          }
          if (images.length) {
            await awaitAttachmentUploads(images.map((image) => image.id));
            await refreshExpiredAttachmentUploads({ environmentId, images, draftTarget: target });
          }
          const attachments = getUploadedAttachments({ environmentId, images });
          if (!attachments) return null;
          const result = await start({
            environmentId: thread.environmentId,
            input: {
              commandId: CommandId.make(randomUUID()),
              threadId: thread.id,
              message: {
                messageId: MessageId.make(randomUUID()),
                role: "user",
                text: [row.top?.text, text].filter(Boolean).join("\n\n"),
                attachments,
              },
              runtimeMode: thread.runtimeMode,
              interactionMode: thread.interactionMode,
              dispatchMode: "auto",
              createdAt: new Date().toISOString(),
              resendAfterSocketLoss: false,
            },
          });
          if (result._tag === "Success") {
            for (const image of images) {
              useComposerDraftStore.getState().removeImage(target, image.id);
              releaseAttachmentUpload(image.id);
            }
          }
          return result;
        });
      }}
    >
      {images.length ? (
        <div className="flex w-full gap-2 overflow-x-auto">
          {images.map((image) => (
            <div key={image.id} className="relative size-14 shrink-0">
              <img
                alt={image.name}
                src={image.previewUrl}
                className="size-full rounded-lg object-cover"
              />
              <Button
                type="button"
                disabled={locked}
                size="icon-xs"
                variant="media-close"
                className="absolute end-0 top-0"
                aria-label={gt`Remove ${{ name: image.name }}`}
                onClick={() => {
                  releaseAttachmentUpload(image.id);
                  useComposerDraftStore.getState().removeImage(target, image.id);
                }}
              >
                <XIcon />
              </Button>
            </div>
          ))}
        </div>
      ) : null}
      <input
        ref={picker}
        type="file"
        className="hidden"
        multiple
        accept={PROVIDER_SEND_TURN_SUPPORTED_IMAGE_MIME_TYPES.join(",")}
        onChange={(event) => {
          if (event.currentTarget.files) attach(event.currentTarget.files);
          event.currentTarget.value = "";
        }}
      />
      <Button
        type="button"
        disabled={locked}
        size="icon-sm"
        variant="ghost-muted"
        aria-label={gt`Attach files`}
        onClick={() => picker.current?.click()}
      >
        <PaperclipIcon />
      </Button>
      <div className="min-w-20 flex-1 [&_textarea]:block [&_textarea]:resize-none [&_textarea]:leading-6">
        <Textarea
          className="block"
          rows={1}
          unstyled
          ref={textareaRef}
          placeholder={gt`Ask`}
          readOnly={speech.freezesEditor}
          data-zen-question-input=""
          aria-label={gt`Ask a question`}
          disabled={locked}
          onPaste={(event) => {
            if (event.clipboardData.files.length) {
              event.preventDefault();
              attach(event.clipboardData.files);
            }
          }}
          value={reply}
          onChange={(event) => onTextChange(event.target.value)}
          onKeyDown={(event) => {
            if (
              event.key === "Enter" &&
              !event.shiftKey &&
              !event.altKey &&
              !event.nativeEvent.isComposing
            ) {
              event.preventDefault();
              if (!event.repeat) event.currentTarget.form?.requestSubmit();
            }
          }}
        />
      </div>
      <span className="contents" data-zen-dictate="">
        <TextFieldSpeechControls speech={speech} disabled={locked} />
      </span>
      {draft?.status ? (
        <span role="status" className="text-sm">
          {
            {
              sent: gt`Sent`,
              sending: gt`Sending`,
              failed: gt`Failed`,
              unknown: gt`Delivery unknown`,
            }[draft.status]
          }
        </span>
      ) : null}

      {ready && draft?.status !== "sent" ? (
        <Button
          size="sm"
          variant="outline"
          disabled={speech.blocksSubmission || locked}
          type="submit"
        >
          {draft?.status === "unknown"
            ? gt`Retry (may duplicate)`
            : draft?.status === "failed"
              ? gt`Retry`
              : gt`Send question`}
        </Button>
      ) : null}
    </form>
  );
}

export function ZenDecisionContext({
  row,
  item,
  phone,
  index,
  full,
  onIndexChange,
  onFullChange,
  onOpen,
  linkedMocks,
}: {
  row: ZenOverviewRow;
  item: ClientInfoItem;
  phone: boolean;
  index: number;
  full: boolean;
  onIndexChange: (index: number) => void;
  onFullChange: (full: boolean) => void;
  onOpen: () => void;
  linkedMocks: ReadonlyArray<LinkedMock>;
}) {
  const gt = useGT();
  const sourceId = useId();
  const [expanded, setExpanded] = useState(false);
  const showSource = !phone || expanded;
  const ref = row.top?.subagent?.thread ?? row.thread;
  const items = useThreadVisibleTurnItems(ref);
  const openUrl = useOpenItemUrl(item.environmentId);
  const turn = readDecisionTurn(items, item.itemId);
  const source = row.top?.sourceText ?? turn.userMessage?.text;
  const request = item.about
    ? row.items.find((entry) => entry.openItem?.itemId === item.about)?.text
    : undefined;
  const examples = item.zenContext
    ?.split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const comparison = examples && examples.length === item.options?.length && examples.length > 1;
  const pages = [...linkedMocks, ...turn.pages];
  const hasSource = request || source || comparison || turn.messageItemIds.length > 0 || item.url;
  if (!hasSource && pages.length === 0) return null;
  return (
    <aside
      data-zen-context=""
      className="min-w-0 space-y-3 rounded-2xl bg-muted/40 p-4 sm:col-start-1 sm:row-start-1 sm:row-end-5 sm:p-5"
    >
      {linkedMocks.length > 0 ? (
        <div className="-mx-3 flex h-[min(50dvh,34rem)] min-h-64 flex-col sm:mx-0">
          <ZenMockPane
            pinKey={null}
            environmentId={ref.environmentId}
            threadRef={ref}
            pages={pages}
            index={Math.min(index, pages.length - 1)}
            full={full}
            phone={phone}
            onIndexChange={onIndexChange}
            onFullChange={onFullChange}
          />
        </div>
      ) : null}
      {hasSource || linkedMocks.length === 0 ? (
        <div className="flex items-center justify-between gap-2">
          {phone ? (
            <Button
              type="button"
              size="sm"
              variant="ghost-muted"
              aria-expanded={expanded}
              aria-controls={sourceId}
              onClick={() => {
                if (expanded && full) onFullChange(false);
                setExpanded(!expanded);
              }}
            >
              <ChevronDownIcon className={expanded ? "rotate-180" : undefined} aria-hidden />
              {gt`Source & context`}
            </Button>
          ) : (
            <h2 className="flex items-center gap-2 text-sm font-medium text-muted-foreground">
              <MessagesSquareIcon className="size-4" aria-hidden />
              {gt`Source & context`}
            </h2>
          )}
          {row.sessionEnded === null ? (
            <Button
              size="icon-sm"
              variant="ghost-muted"
              data-zen-source=""
              aria-label={gt`Open the thread`}
              title={gt`Open the thread`}
              onClick={onOpen}
            >
              <ArrowUpRightIcon />
            </Button>
          ) : null}
        </div>
      ) : null}
      <div id={sourceId} hidden={!showSource} className="space-y-3 empty:hidden">
        {showSource ? (
          <>
            <div className="space-y-3 wrap-anywhere empty:hidden">
              {request && request !== source ? (
                <blockquote className="mb-3 border-s-2 border-foreground/20 ps-3">
                  <SourceContent row={row} text={request} />
                </blockquote>
              ) : null}
              {comparison ? (
                <ol className="grid gap-3">
                  {examples.map((line, i) => (
                    <li
                      className="grid grid-cols-[1.5rem_minmax(0,1fr)] items-start gap-3"
                      key={item.options?.[i]}
                    >
                      <span className="grid size-6 place-items-center rounded-full border border-border font-mono text-xs">
                        {i + 1}
                      </span>
                      <ZenWords text={line} threadRef={ref} />
                    </li>
                  ))}
                </ol>
              ) : source ? (
                <blockquote className="border-s-2 border-foreground/20 ps-3">
                  <SourceContent row={row} text={source} />
                </blockquote>
              ) : null}
              {turn.messageItemIds.length ? (
                <div className="max-h-[28dvh] space-y-3 overflow-y-auto">
                  {turn.messageItemIds.map((id) => (
                    <SourceMessage key={id} id={id} row={row} />
                  ))}
                </div>
              ) : null}
            </div>
            {linkedMocks.length === 0 && turn.pages.length ? (
              <div className="flex h-[48dvh] flex-col">
                <ZenMockPane
                  pinKey={null}
                  environmentId={ref.environmentId}
                  threadRef={ref}
                  pages={turn.pages}
                  index={index}
                  full={full}
                  phone={phone}
                  onIndexChange={onIndexChange}
                  onFullChange={onFullChange}
                />
              </div>
            ) : null}
            {item.url ? (
              <Button size="sm" variant="outline" onClick={() => openUrl(item.url!)}>
                <ArrowUpRightIcon />
                <T>Open the link</T>
              </Button>
            ) : null}
          </>
        ) : null}
      </div>
    </aside>
  );
}
