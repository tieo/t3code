import { useZenNow } from "../zen/useZenQueue";
import { markdownLinkLabels } from "@t3tools/shared/markdownLinks";
import { InfoTick } from "../infoItems/InfoItemParts";
import {
  agendaSecret,
  agendaVisualIndex,
  agendaAnswer,
  agendaDetail,
  type AgendaRow,
} from "@t3tools/client-runtime/state/agenda";
import { AuthOrchestrationOperateScope, InfoItemId, isWebUrl } from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { RowLapsedSecret, RowApproval, RowQuestion } from "../zen/ZenOverviewRow";
import { ZenMockPane } from "../zen/ZenMockPane";
import { InfoIcon, PaperclipIcon, XIcon } from "lucide-react";
import {
  getProviderAttachmentLimitError,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  isProviderSendTurnSupportedImageMimeType,
} from "@t3tools/contracts";
import { randomUUID } from "~/lib/utils";
import {
  useComposerDraftStore,
  useComposerThreadDraft,
  type ComposerImageAttachment,
  type ComposerFileAttachment,
} from "~/composerDraftStore";
import { questionAttachmentDraftId } from "~/questionAttachments";
import {
  awaitAttachmentUploads,
  getUploadedAttachments,
  releaseDraftAttachment,
  retryAttachmentUpload,
  startAttachmentUpload,
  readAttachmentUpload,
  refreshExpiredAttachmentUploads,
} from "~/lib/attachmentUploadQueue";
import {
  classifyComposerAttachmentFile,
  composerFileAttachmentMimeType,
} from "../chat/composerAttachmentFiles";
import { toastManager } from "../ui/toast";
import { useLocale, useGT } from "gt-react";
import { ArrowLeftIcon, EllipsisIcon, EyeIcon, EyeOffIcon } from "lucide-react";
import { useRef, useState, useEffect } from "react";
import { TextFieldSpeechControls, useTextFieldSpeech } from "~/speech/useTextFieldSpeech";
import { useEnvironmentScope } from "~/state/session";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { useOpenItemUrl } from "../infoItems/InfoItemParts";
import { Button } from "../ui/button";
import { ZenDock } from "../zen/ZenDock";
import { ZenOption } from "../zen/ZenOption";
import { readDecisionQuestion, readOptionLabel } from "../zen/zen.logic";
import { editZenDraft, sendZenDraft, useReading } from "../zen/zenReading";

export function AgendaReview({
  row,
  source,
  go,
  back,
  previous,
  next,
}: {
  row: AgendaRow;
  source: React.ReactNode;
  go: (thread: ReturnType<typeof scopeThreadRef>) => void;
  back: () => void;
  previous: (() => void) | undefined;
  next: () => void;
}) {
  const gt = useGT();
  const header = useRef<HTMLHeadingElement>(null);
  const decision = row.kind === "decide" ? readDecisionQuestion(row.text) : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- focus the newly mounted question after queue navigation
  useEffect(() => {
    header.current?.focus({ preventScroll: true });
  }, []);
  const [menu, setMenu] = useState(false);
  const [full, setFull] = useState(false);
  const locale = useLocale();
  const now = Date.parse(useZenNow());
  const secret = agendaSecret(row);
  const detail = agendaDetail(row, now, locale);
  const phone = useMediaQuery("max-md");
  const option = useReading((s) => s.drafts[row.key]?.option);
  const [preview, setPreview] = useState(true);
  const [manual, setManual] = useState<{ option: string | undefined; attachmentId: string } | null>(
    null,
  );
  const [fullView, setFullView] = useState(false);
  const pages = row.visuals;

  const explicit =
    manual && manual.option === option
      ? pages.findIndex((p) => p.attachmentId === manual.attachmentId)
      : -1;
  const index =
    explicit >= 0
      ? explicit
      : agendaVisualIndex(row, option === undefined ? undefined : readOptionLabel(option).label);
  const visual = pages[index];
  const showing = preview && !!visual && row.available && !!row.threadId;
  function leave() {
    if (fullView) setFullView(false);
    else if (showing && phone) setPreview(false);
    else back();
  }
  return (
    <div
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.stopPropagation();
        if (event.defaultPrevented) return;
        if (menu) setMenu(false);
        else if (full) setFull(false);
        else leave();
      }}
      data-agenda-review=""
      className="absolute inset-0 flex min-h-0 flex-col bg-background"
    >
      <header className="flex items-center gap-1 border-b p-2 wco:pr-(--workspace-native-controls-inset) [-webkit-app-region:no-drag]">
        <Button size="icon-sm" variant="ghost" aria-label={gt`Back`} onClick={leave}>
          <ArrowLeftIcon />
        </Button>
        <div className="min-w-0 flex-1 truncate text-sm text-muted-foreground">
          {row.title} · {row.host}
        </div>
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label={gt`Details`}
          aria-expanded={full}
          onClick={() => setFull(!full)}
        >
          <InfoIcon />
        </Button>
        {visual && (
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={gt`Preview`}
            aria-pressed={showing}
            onClick={() => setPreview(!preview)}
          >
            {showing ? <EyeOffIcon /> : <EyeIcon />}
          </Button>
        )}
        <Button
          size="icon-sm"
          variant="ghost"
          aria-expanded={menu}
          aria-label={gt`More`}
          onClick={() => setMenu(!menu)}
        >
          <EllipsisIcon />
        </Button>
      </header>
      {menu && (
        <div className="flex flex-wrap justify-end border-b p-1">
          {previous && <Button variant="ghost" onClick={previous}>{gt`Previous`}</Button>}
          <Button variant="ghost" onClick={next}>{gt`Later`}</Button>
          <Button variant="ghost" onClick={back}>{gt`Queue`}</Button>
        </div>
      )}
      <div
        className={
          phone && showing && !full
            ? "max-h-[25dvh] overflow-y-auto p-3"
            : "min-h-0 flex-1 space-y-3 overflow-y-auto p-4"
        }
      >
        <h2
          ref={header}
          tabIndex={-1}
          className="text-sm font-medium whitespace-pre-wrap [overflow-wrap:anywhere] outline-none"
        >
          {markdownLinkLabels(decision?.heading ?? row.text)}
        </h2>
        {full && (
          <div className="space-y-3 text-sm whitespace-pre-wrap [overflow-wrap:anywhere]">
            {decision?.summary && <p>{markdownLinkLabels(decision.summary)}</p>}
            {detail.tick && <InfoTick state={detail.tick} />}
            {detail.eta}
            {detail.context && <p>{markdownLinkLabels(detail.context)}</p>}
            {detail.changes.length > 0 && (
              <>
                <strong>{gt`What changed?`}</strong>
                <ul className="list-disc pl-4">
                  {detail.changes.map((line) => (
                    <li key={line}>{markdownLinkLabels(line)}</li>
                  ))}
                </ul>
              </>
            )}
            {detail.original && (
              <>
                <strong>{gt`Original request`}</strong>
                <blockquote className="border-l-2 pl-2">{detail.original}</blockquote>
              </>
            )}

            {source}
          </div>
        )}
      </div>
      {showing && (!phone || !full) && row.threadId && visual && (
        <div className="flex min-h-0 flex-1 flex-col bg-background md:fixed md:inset-0 md:left-(--agenda-width) md:z-50">
          <ZenMockPane
            key={visual.attachmentId}
            pinKey={null}
            environmentId={row.environmentId}
            threadRef={scopeThreadRef(row.environmentId, row.threadId)}
            pages={pages}
            index={index}
            full={fullView}
            phone={phone}
            onIndexChange={(i) => {
              const page = pages[i];
              if (page) setManual({ option, attachmentId: page.attachmentId });
            }}
            onFullChange={setFullView}
          />
        </div>
      )}
      {secret ? (
        <RowLapsedSecret key={row.key} item={secret} />
      ) : row.runtime && row.threadId ? (
        <RuntimeGate row={row} open={() => go(scopeThreadRef(row.environmentId, row.threadId!))} />
      ) : row.kind === "decide" && row.threadId ? (
        <AnswerDock
          row={row}
          threadId={row.threadId}
          next={next}
          show={() => {
            setPreview(true);
            setManual(null);
          }}
        />
      ) : (
        <AgendaAction row={row} next={next} />
      )}
    </div>
  );
}
function AnswerDock({
  row,
  next,
  show,
  threadId,
}: {
  row: AgendaRow;
  threadId: NonNullable<AgendaRow["threadId"]>;
  next: () => void;
  show: () => void;
}) {
  const gt = useGT();
  const { environmentId, key } = row;
  const canAct = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const draft = useReading((s) => s.drafts[key]);
  const answer = useAtomCommand(serverEnvironment.answerInfoItem);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const target = questionAttachmentDraftId(environmentId, threadId, "agenda", key);
  const { images, files } = useComposerThreadDraft(target);
  const attachments = [...images, ...files];
  const reply = draft?.reply ?? "";
  const edit = (value: string) => editZenDraft(key, { reply: value, status: undefined });
  const locked =
    !canAct || !row.available || draft?.status === "sending" || draft?.status === "sent";
  function attach(list: FileList) {
    if (locked || !list.length) return;
    const incoming: ComposerImageAttachment[] = [];
    const documents: ComposerFileAttachment[] = [];
    for (const file of list) {
      const image =
        classifyComposerAttachmentFile(file) === "image" &&
        isProviderSendTurnSupportedImageMimeType(file.type);
      if (
        !file.size ||
        file.size > (image ? PROVIDER_SEND_TURN_MAX_IMAGE_BYTES : PROVIDER_SEND_TURN_MAX_FILE_BYTES)
      ) {
        toastManager.add({ type: "error", title: gt`Failed`, description: file.name });
        return;
      }
      const basic = { file, id: randomUUID(), name: file.name, sizeBytes: file.size };
      if (image) incoming.push({ ...basic, type: "image", mimeType: file.type, previewUrl: "" });
      else
        documents.push({ ...basic, type: "file", mimeType: composerFileAttachmentMimeType(file) });
    }
    const error = getProviderAttachmentLimitError([...attachments, ...incoming, ...documents]);
    if (error) {
      toastManager.add({ type: "error", title: gt`Failed`, description: error });
      return;
    }
    const store = useComposerDraftStore.getState();
    if (incoming.length)
      store.addImages(
        target,
        incoming.map((image) => ({ ...image, previewUrl: URL.createObjectURL(image.file) })),
      );
    if (documents.length) store.addFiles(target, documents, { appendReference: false });
    textareaRef.current?.focus();
  }
  function remove(attachment: ComposerImageAttachment | ComposerFileAttachment) {
    const store = useComposerDraftStore.getState();
    if (attachment.type === "image") store.removeImage(target, attachment.id);
    else store.removeFile(target, attachment.id);
    releaseDraftAttachment(attachment);
  }
  const speech = useTextFieldSpeech({
    environmentId,
    projectId: row.projectId ?? undefined,
    ownerKey: key,
    text: reply,
    textareaRef,
    onTextChange: edit,
    disabled: locked,
    offerSetup: true,
  });
  const input = agendaAnswer(row, draft?.option, reply);

  const options = row.options ?? [];
  function pick(value: string) {
    const clear = draft?.option === value;
    editZenDraft(key, { option: clear ? undefined : value, status: undefined });
    if (clear) textareaRef.current?.focus();
    else show();
  }
  function send() {
    if (!input || locked || speech.blocksSubmission) return;
    void sendZenDraft(key, async () => {
      for (const image of attachments) {
        const upload =
          readAttachmentUpload(image.id)?.status === "failed"
            ? retryAttachmentUpload
            : startAttachmentUpload;
        upload({ environmentId, image, draftTarget: target });
      }
      if (attachments.length) {
        await awaitAttachmentUploads(attachments.map((file) => file.id));
        await refreshExpiredAttachmentUploads({
          environmentId,
          images: attachments,
          draftTarget: target,
        });
      }
      const uploaded = getUploadedAttachments({ environmentId, images: attachments });
      if (!uploaded) return null;
      const result = await answer({
        environmentId,
        input: uploaded.length ? { ...input, uploads: { threadId, attachments: uploaded } } : input,
      });
      if (result._tag === "Success") attachments.forEach(remove);
      return result;
    }).then(() => {
      if (useReading.getState().drafts[key]?.status === "sent") next();
    });
  }
  return (
    <footer
      onPaste={(event) => {
        if (event.clipboardData.files.length) {
          event.preventDefault();
          attach(event.clipboardData.files);
        }
      }}
      onDragOver={(event) => {
        if (event.dataTransfer.types.includes("Files")) event.preventDefault();
      }}
      onDrop={(event) => {
        if (event.dataTransfer.files.length) {
          event.preventDefault();
          attach(event.dataTransfer.files);
        }
      }}
      className="flex max-h-[60%] min-h-0 flex-col gap-2 border-t p-3 mb-safe"
    >
      {options.length > 0 && (
        <div
          className="min-h-0 space-y-1 overflow-y-auto overscroll-contain"
          onKeyDown={(event) => {
            if (locked || !["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(event.key))
              return;
            const buttons = Array.from(
              event.currentTarget.querySelectorAll<HTMLButtonElement>("[data-zen-option]"),
            );
            const index = buttons.findIndex((b) => b === document.activeElement);
            if (index < 0) return;
            event.preventDefault();
            const i =
              (index +
                (event.key === "ArrowUp" || event.key === "ArrowLeft" ? -1 : 1) +
                options.length) %
              options.length;
            buttons[i]?.focus();
            editZenDraft(key, { option: options[i], status: undefined });
            show();
          }}
        >
          {options.map((value, index) => {
            const label = readOptionLabel(value);
            return (
              <ZenOption
                key={value}
                index={index}
                label={label.label}
                certainty={label.certainty}
                recommended={label.recommended}
                multiSelect={false}
                state={draft?.option === value ? "picked" : "idle"}
                disabled={locked}
                onSelect={() => pick(value)}
              />
            );
          })}
        </div>
      )}
      {(draft?.status === "unknown" || draft?.status === "failed") && (
        <span role="alert">{draft.status === "unknown" ? gt`Delivery unknown` : gt`Failed`}</span>
      )}
      <input
        type="file"
        multiple
        hidden
        ref={picker}
        onChange={(event) => {
          if (event.currentTarget.files) attach(event.currentTarget.files);
          event.currentTarget.value = "";
        }}
      />
      {attachments.length > 0 && (
        <div className="flex shrink-0 gap-1 overflow-x-auto">
          {attachments.map((file) => (
            <Button
              key={file.id}
              disabled={locked}
              size="sm"
              variant="outline"
              onClick={() => remove(file)}
            >
              <span className="max-w-40 truncate">{file.name}</span>
              <XIcon />
            </Button>
          ))}
        </div>
      )}
      <ZenDock
        textareaRef={textareaRef}
        value={reply}
        onChange={edit}
        onSubmit={send}
        placeholder={draft?.option ? gt`Add a note` : gt`Or write your own answer`}
        label={gt`Your own answer`}
        submitLabel={gt`Send answer`}
        disabled={locked || speech.blocksSubmission}
        pending={draft?.status === "sending"}
        sendsAlone={!!input}
        voice={
          <>
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              aria-label={gt`Attach files`}
              disabled={locked}
              onClick={() => picker.current?.click()}
            >
              <PaperclipIcon />
            </Button>
            <TextFieldSpeechControls speech={speech} disabled={locked} />
          </>
        }
      />
    </footer>
  );
}

export function AgendaAction({ row, next }: { row: AgendaRow; next: () => void }) {
  const gt = useGT();
  const canAct = useEnvironmentScope(row.environmentId, AuthOrchestrationOperateScope);
  const open = useOpenItemUrl(row.environmentId);
  const seen = useAtomCommand(serverEnvironment.markInfoItemsSeen);
  const done = useAtomCommand(serverEnvironment.markInfoItemsDone);
  const [status, setStatus] = useState<"idle" | "pending" | "failed">("idle");
  async function mark() {
    setStatus("pending");
    const result = await (row.kind === "act" ? done : seen)({
      environmentId: row.environmentId,
      input: { itemIds: [InfoItemId.make(row.id)] },
    });
    if (result._tag === "Success") next();
    else setStatus("failed");
  }
  return (
    <div className="flex flex-wrap gap-2 p-2">
      {row.url && row.available && isWebUrl(row.url) && (
        <Button onClick={() => open(row.url!)}>{gt`Open`}</Button>
      )}
      {row.step !== "phone" && (
        <Button
          variant="outline"
          disabled={!canAct || !row.available || status === "pending"}
          onClick={() => void mark()}
        >
          {status === "failed" ? gt`Retry` : row.kind === "act" ? gt`Done` : gt`Mark as seen`}
        </Button>
      )}
    </div>
  );
}

export function AgendaDelivery({ row }: { row: AgendaRow }) {
  const gt = useGT();
  const canAct = useEnvironmentScope(row.environmentId, AuthOrchestrationOperateScope);
  const retry = useAtomCommand(serverEnvironment.answerInfoItem);
  const [pending, setPending] = useState(false);
  const failed = !!row.deliveryFailures;
  return (
    <div role="status" className="flex items-center gap-2">
      {failed && !pending ? gt`Delivery unknown` : gt`Sending…`}
      {failed && (
        <Button
          disabled={pending || !canAct || !row.available}
          variant="outline"
          onClick={async () => {
            setPending(true);
            await retry({
              environmentId: row.environmentId,
              input: { itemId: InfoItemId.make(row.id), retryDelivery: true },
            }).finally(() => setPending(false));
          }}
        >{gt`Retry`}</Button>
      )}
    </div>
  );
}

function RuntimeGate({ row, open }: { row: AgendaRow; open: () => void }) {
  const gt = useGT();
  const answer = row.runtime?.inlineAnswer;
  const requestId = row.runtime?.requestId;
  if (!row.threadId) return null;
  const thread = scopeThreadRef(row.environmentId, row.threadId);
  return (
    <footer className="max-h-[55%] space-y-2 overflow-auto border-t p-3">
      {requestId && answer?.kind === "approval" && (
        <RowApproval thread={thread} answer={answer} requestId={requestId} detail="" />
      )}
      {requestId && answer?.kind === "pick" && (
        <RowQuestion thread={thread} answer={answer} requestId={requestId} />
      )}
      <Button onClick={open} variant="outline">{gt`Open thread`}</Button>
    </footer>
  );
}
