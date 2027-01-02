import { cardsDeckAtom, globalCardsDeckAtom } from "~/state/attention-deck";
import { GuestPendingMessages } from "./GuestShareControls";
import { ExpandedImageDialog } from "./ExpandedImageDialog";
import type { ExpandedImagePreview } from "./ExpandedImagePreview";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { scopeProjectRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { resolveProvidersForCwd } from "@t3tools/client-runtime/providerSkills";
import {
  type AttentionCard,
  type AttentionDeck,
  type AttentionDeckFilter,
  attentionCardPreview,
  attentionCardLabel,
  cardKinds,
  attentionPage,
  createAttentionBodyAtom,
  submitAttentionCardAnswer,
} from "@t3tools/client-runtime/state/attention-deck";
import { canSnooze } from "@t3tools/client-runtime/state/thread-settled";
import { nextMissingQuestion } from "@t3tools/client-runtime/state/pending-user-input";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { createModelSelection } from "@t3tools/shared/model";
import { useGT, useMessages } from "gt-react";
import {
  AlarmClockIcon,
  AlarmClockOffIcon,
  ArrowRightIcon,
  ArrowUpIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CircleCheckIcon,
  ClockIcon,
  ListIcon,
  MessagesSquareIcon,
  MessageCircleQuestionIcon,
  ShieldCheckIcon,
  KeyboardIcon,
  FileTextIcon,
  UserRoundIcon,
  XIcon,
} from "lucide-react";
import { type ReactNode, use, useEffect, useRef, useState } from "react";
import { useStore } from "zustand";
import { desktopCardsStore, filterDesktopCards } from "~/state/desktopCards";
import {
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  useComposerDraftStore,
} from "~/composerDraftStore";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { useClientSettings, useEnvironmentSettings } from "~/hooks/useSettings";
import { useTheme } from "~/hooks/useTheme";
import { useThreadActions } from "~/hooks/useThreadActions";
import type { ShortcutMatchContext } from "~/keybindings";
import type { TerminalContextDraft } from "~/lib/terminalContext";
import { cn, newMessageId } from "~/lib/utils";
import { useProject } from "~/state/entities";
import { useEnvironment, useEnvironmentProvidersIgnoringCheckedAt } from "~/state/environments";
import { primaryServerKeybindingsAtom } from "~/state/server";
import * as Option from "effect/Option";
import { boundAttachmentIds, withMessageContext } from "../ChatView.logic";
import { buildMessageContext } from "../../lib/composerContextRecords";
import {
  readAttachmentUpload,
  startAttachmentUpload,
  retryAttachmentUpload,
} from "../../lib/attachmentUploadQueue";
import { environmentFileUploadLimit } from "./composerAttachmentFiles";
import { prepareTurnAttachments } from "./chatViewSend";
import { usePreparedConnection, useEnvironmentScope } from "~/state/session";
import { environmentThreadDetails, startComposerTurn } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { buildThreadRouteParams } from "~/threadRoutes";
import ChatMarkdown from "../ChatMarkdown";
import { ThreadSnoozeMenuItems } from "../ThreadSnoozeMenuItems";
import { Button } from "../ui/button";
import { Menu, MenuPopup, MenuTrigger } from "../ui/menu";
import { Dialog, DialogPopup, DialogTitle } from "../ui/dialog";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { toastManager } from "../ui/toast";
import { ChatComposer, type ChatComposerHandle } from "./ChatComposer";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";
import { ComposerPendingUserInputPanel } from "./ComposerPendingUserInputPanel";
import type { ComposerPromptHistory } from "./composerPromptHistory";
import { ComposerSurface, composerMainSurfaceClassName } from "./ComposerSurface";
import { ApprovalCard } from "./TimelinePendingApprovalRow";
import { usePendingThreadRequests, usePendingUserInputDraft } from "./usePendingThreadRequests";

const EMPTY_PROVIDERS: ReadonlyArray<ServerProvider> = [];
const EMPTY_BANNERS: readonly ComposerBannerStackItem[] = [];
const EMPTY_PROMPT_HISTORY: ComposerPromptHistory = { entries: [], earlier: null };
const READ_EMPTY_PROMPT_HISTORY = () => EMPTY_PROMPT_HISTORY;
const NOOP = () => {};
const RETURN_FALSE = () => false;
const DECK_SHORTCUT_CONTEXT = (): ShortcutMatchContext => ({
  terminalFocus: false,
  terminalOpen: false,
  previewFocus: false,
  previewOpen: false,
  isWeb: true,
  isDesktop: false,
});

const rowIcons = {
  question: MessageCircleQuestionIcon,
  approval: ShieldCheckIcon,
  result: CircleCheckIcon,
  input: KeyboardIcon,
  plan: FileTextIcon,
  guest: UserRoundIcon,
};

export default function AttentionDeckDialog({
  scope,
  filter,
  onClose,
}: {
  scope?: ScopedThreadRef;
  filter?: AttentionDeckFilter | undefined;
  onClose: () => void;
}) {
  const deck = useAtomValue(cardsDeckAtom(scope, filter));
  return <AttentionDeckView deck={deck} onClose={onClose} />;
}

export function DesktopAttentionDeck({
  scope,
  onClose,
}: {
  scope: ScopedThreadRef;
  onClose: () => void;
}) {
  const local = useAtomValue(cardsDeckAtom(scope));
  const global = useAtomValue(globalCardsDeckAtom);
  const filter = useStore(desktopCardsStore, (state) => state.filter);
  const navigate = useNavigate();
  const deck = { ...local, items: filterDesktopCards(local.items, filter) };
  const hasOpenCards = deck.items.some((card) => !card.snoozed);
  const hadOpenCards = useRef(false);
  const advancing = useRef(false);
  const next = filterDesktopCards(global.items, filter).find(
    (card) => !card.snoozed && scopedThreadKey(card) !== scopedThreadKey(scope),
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- confirmation from the server removes the final card and drives router navigation.
  useEffect(() => {
    if (local.loading) return;
    if (hasOpenCards) {
      hadOpenCards.current = true;
      return;
    }
    if (!hadOpenCards.current && local.items.some((card) => card.snoozed)) return;
    if (hadOpenCards.current && global.loading) return;
    if (hadOpenCards.current && next) {
      if (advancing.current) return;
      advancing.current = true;
      void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(next) });
    } else if (!local.submitting) {
      onClose();
    }
  }, [
    global.loading,
    hasOpenCards,
    local.items,
    local.loading,
    local.submitting,
    navigate,
    next,
    onClose,
  ]);

  return <AttentionDeckView deck={deck} onClose={onClose} inline />;
}

export function AttentionDeckView({
  deck,
  onClose,
  inline = false,
}: {
  deck: AttentionDeck;
  onClose: () => void;
  inline?: boolean;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const { settleThread, snoozeThread, unsnoozeThread } = useThreadActions();
  const [selected, setSelected] = useState<string | null>(null);
  const [snoozed, setSnoozed] = useState(false);
  const wide = useMediaQuery("lg");
  const [list, setList] = useState(false);
  const [previous, setPrevious] = useState(deck);
  const [clearedCount, setClearedCount] = useState(0);
  const [now] = useState(() => new Date().toISOString());
  const { card, items, index, snoozedCount } = attentionPage(deck, selected, snoozed, previous);
  if (card && !deck.loading && card.key !== selected) setSelected(card.key);
  if (deck !== previous && !deck.loading) {
    if (inline && !snoozed) {
      const currentKeys = new Set(items.map((item) => item.key));
      const cleared = previous.items.filter((item) => !item.snoozed && !currentKeys.has(item.key));
      if (cleared.length > 0) setClearedCount(clearedCount + cleared.length);
    }
    setPrevious(deck);
  }
  const allowed = useEnvironmentScope(card?.environmentId ?? null, AuthOrchestrationOperateScope);
  const choose = (item: AttentionCard | undefined) => {
    if (item) {
      setSelected(item.key);
      if (!wide) setList(false);
    }
  };
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const [snoozeMenuOpen, setSnoozeMenuOpen] = useState(false);
  const triage = async (action: "settle" | "wake" | { snoozedUntil: string }) => {
    if (!card) return;
    const ref = { environmentId: card.environmentId, threadId: card.threadId };
    const result = await (action === "settle"
      ? settleThread(ref)
      : action === "wake"
        ? unsnoozeThread(ref)
        : snoozeThread(ref, action.snoozedUntil));
    if (result._tag === "Failure")
      toastManager.add({ type: "error", title: gt`Could not update thread` });
  };
  const openCurrentThread = () => {
    if (!card) return;
    onClose();
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(card),
    });
  };
  const m = useMessages();
  const cleared = snoozed ? 0 : clearedCount;
  const progress = deck.loading
    ? gt`Loading…`
    : card
      ? `${cleared + index + 1} / ${cleared + items.length}`
      : "0 / 0";
  const progressLabel = (
    <span aria-live="polite" className="px-1 text-xs text-muted-foreground tabular-nums">
      {progress}
    </span>
  );
  const selectQuestion = (questionIndex: number) =>
    choose(
      items.find(
        (item) =>
          item.threadId === card?.threadId &&
          item.environmentId === card?.environmentId &&
          item.kind === "question" &&
          item.requestId === card.requestId &&
          item.questionIndex === questionIndex,
      ),
    );
  const content = (
    <>
      <header className="flex items-center gap-2 border-b px-3 py-2">
        {inline ? null : (
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={gt`Show list`}
            aria-expanded={wide ? !list : list}
            onClick={() => setList(!list)}
          >
            <ListIcon className="size-4" aria-hidden="true" />
          </Button>
        )}
        <div className="min-w-0 flex-1">
          {inline ? (
            <h2 className="font-medium">{gt`Cards`}</h2>
          ) : card ? (
            <DialogTitle>
              <button
                type="button"
                className="block max-w-full truncate text-start hover:underline"
                dir="auto"
                aria-label={`${gt`Open thread`} ${card.title}`}
                onClick={openCurrentThread}
              >
                {card.title}
              </button>
            </DialogTitle>
          ) : (
            <DialogTitle>{gt`Cards`}</DialogTitle>
          )}
        </div>
        {inline ? null : (
          <div className="flex shrink-0 items-center gap-0.5">
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={gt`Previous`}
              disabled={index === 0}
              onClick={() => choose(items[index - 1])}
            >
              <ChevronLeftIcon className="size-4" aria-hidden="true" />
            </Button>
            {progressLabel}
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={gt`Next`}
              disabled={index + 1 >= items.length}
              onClick={() => choose(items[index + 1])}
            >
              <ChevronRightIcon className="size-4" aria-hidden="true" />
            </Button>
          </div>
        )}
        <div className="flex shrink-0 items-center gap-1">
          {snoozedCount > 0 || snoozed ? (
            <Button
              size="sm"
              variant="ghost"
              aria-pressed={snoozed}
              onClick={() => {
                setSnoozed(!snoozed);
                setSelected(null);
              }}
            >
              <ClockIcon className="size-4" aria-hidden="true" />
              {snoozed ? gt`Open` : gt`Snoozed`}{" "}
              {snoozed ? deck.items.length - snoozedCount : snoozedCount}
            </Button>
          ) : null}
          {card && card.snoozed ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    aria-label={gt`Unsnooze`}
                    disabled={!allowed}
                    onClick={() => void triage("wake")}
                  />
                }
              >
                <AlarmClockOffIcon className="size-4" aria-hidden="true" />
              </TooltipTrigger>
              <TooltipPopup>{gt`Unsnooze`}</TooltipPopup>
            </Tooltip>
          ) : card && canSnooze(card.thread, { now }) ? (
            <Menu open={snoozeMenuOpen} onOpenChange={setSnoozeMenuOpen}>
              <MenuTrigger
                render={
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    aria-label={gt`Snooze thread`}
                    disabled={!allowed}
                  />
                }
              >
                <AlarmClockIcon className="size-4" aria-hidden="true" />
              </MenuTrigger>
              <MenuPopup side="bottom" align="end">
                <ThreadSnoozeMenuItems
                  open={snoozeMenuOpen}
                  environmentId={card.environmentId}
                  timestampFormat={timestampFormat}
                  onSnooze={(choice) => void triage(choice)}
                />
              </MenuPopup>
            </Menu>
          ) : null}
          {card && card.kind === "result" ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    aria-label={gt`Settle`}
                    disabled={!allowed}
                    onClick={() => void triage("settle")}
                  />
                }
              >
                <CircleCheckIcon className="size-4" aria-hidden="true" />
              </TooltipTrigger>
              <TooltipPopup>{gt`Settle`}</TooltipPopup>
            </Tooltip>
          ) : null}
          <Tooltip>
            <TooltipTrigger
              render={
                <Button size="icon-sm" variant="ghost" aria-label={gt`Close`} onClick={onClose} />
              }
            >
              <XIcon className="size-4" aria-hidden="true" />
            </TooltipTrigger>
            <TooltipPopup>{gt`Close`}</TooltipPopup>
          </Tooltip>
        </div>
      </header>
      {inline ? (
        <div className="flex min-h-0 flex-1 flex-col">
          {card ? (
            <CardDetail
              key={card.key}
              card={card}
              next={selectQuestion}
              accordion={{
                before: items.slice(0, index),
                after: items.slice(index + 1),
                choose,
                progress: progressLabel,
              }}
            />
          ) : (
            <div className="m-auto text-muted-foreground">
              {deck.loading ? gt`Loading…` : deck.submitting ? gt`Sending…` : gt`All caught up`}
            </div>
          )}
        </div>
      ) : (
        <div className="flex min-h-0 flex-1">
          <nav
            aria-label={gt`Cards`}
            className={cn(
              "min-h-0 overflow-y-auto border-e p-2",
              list ? "w-full lg:hidden" : "hidden w-72 shrink-0 lg:block",
            )}
          >
            {items.map((item) => {
              const KindIcon = rowIcons[item.kind];
              const kind = m(cardKinds[item.kind].label);
              const label = attentionCardLabel(item);
              return (
                <button
                  type="button"
                  key={item.key}
                  aria-current={card?.key === item.key}
                  aria-label={[kind, attentionCardPreview(item), item.title]
                    .filter(Boolean)
                    .join(" · ")}
                  onClick={() => choose(item)}
                  onKeyDown={(event) => {
                    const row = event.currentTarget;
                    const target =
                      event.key === "ArrowDown"
                        ? row.nextElementSibling
                        : event.key === "ArrowUp"
                          ? row.previousElementSibling
                          : event.key === "Home"
                            ? row.parentElement?.firstElementChild
                            : event.key === "End"
                              ? row.parentElement?.lastElementChild
                              : null;
                    if (target instanceof HTMLButtonElement) {
                      event.preventDefault();
                      target.focus();
                      target.click();
                    }
                  }}
                  className="mb-1 flex w-full flex-col gap-1.5 rounded-lg px-3 py-2.5 text-start hover:bg-accent aria-current:bg-primary/10 aria-current:ring-1 aria-current:ring-primary/30 aria-current:ring-inset"
                >
                  <span
                    className={cn(
                      "flex items-center gap-1.5 text-xs font-semibold",
                      item.kind === "result"
                        ? "text-success-foreground"
                        : item.kind === "input" || item.kind === "approval"
                          ? "text-warning-foreground"
                          : "text-primary",
                    )}
                  >
                    <KindIcon className="size-4" />
                    {kind}
                  </span>
                  <span
                    className="line-clamp-4 w-full text-sm leading-4.75 font-medium wrap-anywhere"
                    dir="auto"
                  >
                    {label}
                  </span>
                  {label !== item.title && (
                    <span className="flex w-full items-start gap-1.5 text-xs text-muted-foreground">
                      <MessagesSquareIcon className="mt-0.5 size-3.5 shrink-0" />
                      <span dir="auto" className="line-clamp-2 wrap-anywhere">
                        {item.title}
                      </span>
                    </span>
                  )}
                </button>
              );
            })}
          </nav>
          <div className={cn("flex min-w-0 flex-1 flex-col", list && "max-lg:hidden")}>
            {card ? (
              <CardDetail key={card.key} card={card} next={selectQuestion} />
            ) : (
              <div className="m-auto text-muted-foreground">
                {deck.loading ? gt`Loading…` : deck.submitting ? gt`Sending…` : gt`All caught up`}
              </div>
            )}
          </div>
        </div>
      )}
    </>
  );

  if (inline) {
    return (
      <section
        aria-label={gt`Cards`}
        data-desktop-cards
        className="absolute inset-0 z-30 flex flex-col overflow-hidden bg-background motion-safe:animate-desktop-cards-unfold"
        onKeyDown={(event) => {
          if (event.key === "Escape" && !event.defaultPrevented) {
            event.stopPropagation();
            onClose();
          }
        }}
      >
        {content}
      </section>
    );
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup variant="fullscreen" bottomStickOnMobile={false} showCloseButton={false}>
        <div className="shrink-0 pt-safe" />
        {content}
        <div className="shrink-0 pb-safe" />
      </DialogPopup>
    </Dialog>
  );
}

function CardDetail({
  card,
  next,
  accordion,
}: {
  card: AttentionCard;
  next: (index: number) => void;
  accordion?: {
    before: readonly AttentionCard[];
    after: readonly AttentionCard[];
    choose: (card: AttentionCard) => void;
    progress: ReactNode;
  };
}) {
  const gt = useGT();
  const { thread, environmentId, threadId, questionIndex, requests, requestId } = card;
  const registry = use(RegistryContext);
  const ref = { environmentId, threadId };
  const body = useAtomValue(createAttentionBodyAtom(card, environmentThreadDetails));
  const activeEnvironment = useEnvironment(environmentId);
  const serverConfig = activeEnvironment?.serverConfig ?? null;
  const supportsQuestionAttachments = serverConfig != null;
  const { maxFileAttachmentBytes, indirectRoute } = environmentFileUploadLimit(
    serverConfig,
    Option.getOrNull(usePreparedConnection(environmentId)),
  );
  const allowed = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const project = useProject(scopeProjectRef(environmentId, thread.projectId));
  const settings = useEnvironmentSettings(environmentId);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const { resolvedTheme } = useTheme();
  const providersByEnvironment = useEnvironmentProvidersIgnoringCheckedAt();
  const gitCwd = thread.worktreePath ?? project?.workspaceRoot ?? null;
  const providerStatuses = resolveProvidersForCwd(
    providersByEnvironment.get(environmentId) ?? EMPTY_PROVIDERS,
    gitCwd,
  );
  const draftRuntimeMode = useComposerDraftStore(
    (store) => store.getComposerDraft(ref)?.runtimeMode ?? null,
  );
  const draftModelSelection = useComposerDraftStore((store) => {
    const draft = store.getComposerDraft(ref);
    return draft?.activeProvider
      ? (draft.modelSelectionByProvider[draft.activeProvider] ?? null)
      : null;
  });
  const startTurn = useOrchestrationCommand(startComposerTurn);
  const [image, setImage] = useState<ExpandedImagePreview | null>(null);
  const [sending, setSending] = useState(false);
  const [customAnswerVisible, setCustomAnswerVisible] = useState(false);
  const [multipleModelSelections, setMultipleModelSelections] =
    useState<ReadonlyArray<ModelSelection> | null>(null);
  const promptRef = useRef("");
  const composerImagesRef = useRef<ComposerImageAttachment[]>([]);
  const composerFilesRef = useRef<ComposerFileAttachment[]>([]);
  const composerTerminalContextsRef = useRef<TerminalContextDraft[]>([]);
  const composerRef = useRef<ChatComposerHandle | null>(null);
  const handlers = usePendingThreadRequests({
    environmentId,
    activeThreadId: threadId,
    serverProjection: { thread: thread.source },
    pendingRequests: requests
      ? {
          approvals: requests.approvals.filter((a) => a.requestId === requestId),
          userInputs: requests.userInputs.filter((q) => q.requestId === requestId),
        }
      : null,
    supportsQuestionAttachments,
    composerDraftTarget: ref,
    setComposerDraftPrompt: useComposerDraftStore((s) => s.setPrompt),
    promptRef,
    composerRef,
    setThreadError: (_, error) => {
      if (error) toastManager.add({ type: "error", title: error });
    },
    deck: {
      questionIndex,
      next,
      submit: (answer) => void submitAttentionCardAnswer(registry, card, answer),
    },
  });
  const {
    activePendingUserInput: input,
    activePendingApproval: approval,
    activePendingIsResponding,
  } = handlers;
  const draft = usePendingUserInputDraft({
    environmentId,
    activeThreadId: threadId,
    activePendingUserInput: input,
    supportsQuestionAttachments,
    questionIndex,
  });
  const question = input?.questions[questionIndex];
  const missing = input
    ? nextMissingQuestion(input.questions, draft.activePendingDraftAnswers, questionIndex)
    : null;
  const disabled = !allowed || activePendingIsResponding;
  const directAnswer =
    question?.decision !== undefined && !question.multiSelect && question.options.length > 0;
  const showCustomAnswerChoice =
    directAnswer &&
    question.allowCustomAnswer !== false &&
    !customAnswerVisible &&
    !draft.activePendingProgress?.customAnswer;
  const reportSendError = (error: unknown) => {
    toastManager.add({
      type: "error",
      title: gt`Could not update thread`,
      description: String(error),
    });
  };
  const send = async () => {
    const promptAtSend = promptRef.current;
    const promptText = promptAtSend.trim();
    const staged = [...composerImagesRef.current, ...composerFilesRef.current];
    if (
      !allowed ||
      sending ||
      (!promptText && !staged.length) ||
      composerRef.current?.hasPendingAttachments()
    )
      return;
    const store = useComposerDraftStore.getState();
    const contents = store.getComposerDraft(ref);
    const terminalContexts = composerTerminalContextsRef.current;
    setSending(true);
    try {
      if (serverConfig) {
        for (const image of staged) {
          const upload =
            readAttachmentUpload(image.id)?.status === "failed"
              ? retryAttachmentUpload
              : startAttachmentUpload;
          upload({ environmentId, image, draftTarget: ref });
        }
      }
      const attachments = await prepareTurnAttachments({
        environmentId,
        attachments: staged,
        usesAttachmentUploads: serverConfig !== null,
        draftTarget: ref,
      });
      const ids = boundAttachmentIds(attachments, staged);
      const context = buildMessageContext({
        terminalContexts,
        reviewComments: contents?.reviewComments ?? [],
        previewAnnotations: contents?.previewAnnotations ?? [],
        threadContexts: contents?.threadContexts ?? [],
        environmentContexts: contents?.environmentContexts ?? [],
        replyTo: contents?.replyTo ?? null,
        attachments: staged.map((attachment, index) => ({
          attachment,
          attachmentId: ids[index] ?? attachment.id,
        })),
      });
      const result = await startTurn({
        environmentId,
        input: {
          threadId,
          message: {
            messageId: newMessageId(),
            role: "user",
            attachments,
            ...withMessageContext({ text: promptText, context }),
          },
          modelSelection: draftModelSelection ?? thread.modelSelection,
          runtimeMode: draftRuntimeMode ?? thread.runtimeMode,
          interactionMode: thread.interactionMode,
          createdAt: new Date().toISOString(),
        },
      });
      if (result._tag === "Failure") {
        reportSendError(result.cause);
        setSending(false);
        return;
      }
      const live = store.getComposerDraft(ref);
      const liveAttachments = [...(live?.images ?? []), ...(live?.files ?? [])];
      // Upload stamps replace the draft object while the user-visible contents stay the same.
      if (
        promptRef.current === promptAtSend &&
        live?.prompt === contents?.prompt &&
        live?.replyTo === contents?.replyTo &&
        liveAttachments.length === staged.length &&
        liveAttachments.every((item, index) => item.id === staged[index]?.id) &&
        live?.terminalContexts === contents?.terminalContexts &&
        live?.previewAnnotations === contents?.previewAnnotations &&
        live?.reviewComments === contents?.reviewComments &&
        live?.threadContexts === contents?.threadContexts &&
        live?.environmentContexts === contents?.environmentContexts &&
        !composerRef.current?.hasPendingAttachments()
      ) {
        promptRef.current = "";
        useComposerDraftStore.getState().clearComposerContent(ref);
      }
    } catch (error) {
      reportSendError(error);
    }
    setSending(false);
  };
  const accordionRows = (items: readonly AttentionCard[]) =>
    items.map((item) => {
      const Icon = rowIcons[item.kind];
      return (
        <button
          key={item.key}
          type="button"
          aria-expanded={false}
          onClick={() => accordion?.choose(item)}
          className="flex w-full items-center gap-2 border-b px-3 py-2 text-start text-sm hover:bg-accent"
        >
          <Icon className="size-4 shrink-0" />
          <span dir="auto" className="min-w-0 wrap-anywhere">
            {attentionCardLabel(item)}
          </span>
        </button>
      );
    });

  return (
    <>
      <div className="min-h-0 flex-1 overflow-y-auto scrollbar-gutter-both">
        <div className="mx-auto w-full min-w-0 max-w-5xl px-3 py-4 wrap-anywhere sm:px-6">
          {accordion ? accordionRows(accordion.before) : null}
          {accordion ? (
            <h3 dir="auto" className="border-b bg-accent px-3 py-2 text-sm font-medium">
              {question?.header || attentionCardLabel(card)}
            </h3>
          ) : null}
          {input && question ? (
            <ComposerPendingUserInputPanel
              embedded
              pendingUserInputs={handlers.pendingUserInputs}
              threadRef={ref}
              cwd={thread.worktreePath ?? undefined}
              disabled={disabled}
              respondingRequestIds={handlers.respondingRequestIds}
              answers={draft.activePendingDraftAnswers}
              questionIndex={questionIndex}
              onToggleOption={handlers.onSelectActivePendingUserInputOption}
              onAdvance={handlers.onAdvanceActivePendingUserInput}
              onDismiss={handlers.onDismissUserInput}
            />
          ) : card.guest ? (
            <>
              <GuestPendingMessages
                threadRef={ref}
                messageId={card.guest.message.id}
                onImageExpand={setImage}
              />
              {image ? (
                <ExpandedImageDialog preview={image} onClose={() => setImage(null)} />
              ) : null}
            </>
          ) : approval ? (
            <ApprovalCard
              approval={approval}
              activeThreadEnvironmentId={environmentId}
              canOperateThread={allowed}
              respondingRequestIds={handlers.respondingRequestIds}
              onRespondToApproval={handlers.onRespondToApproval}
            />
          ) : body.status === "loading" ? (
            <div className="text-sm text-muted-foreground">{gt`Loading…`}</div>
          ) : body.status === "missing" ? (
            <div className="text-sm text-muted-foreground">
              {gt`Message unavailable here. Open the thread to inspect it.`}
            </div>
          ) : (
            <ChatMarkdown
              text={body.text}
              threadRef={ref}
              cwd={thread.worktreePath ?? undefined}
              lineBreaks
              className="select-text wrap-anywhere"
            />
          )}
          {accordion ? accordionRows(accordion.after) : null}
        </div>
      </div>
      {accordion ? (
        <div className="mx-auto flex w-full max-w-5xl justify-end px-3 sm:px-6">
          {accordion.progress}
        </div>
      ) : null}
      {card.guest ||
      (directAnswer && question.allowCustomAnswer === false) ? null : showCustomAnswerChoice ? (
        <div className="mx-auto w-full max-w-5xl px-3 pb-3 sm:px-6">
          <Button
            size="sm"
            variant="ghost"
            disabled={disabled}
            onClick={() => setCustomAnswerVisible(true)}
          >
            {gt`Your answer`}
          </Button>
        </div>
      ) : question && !accordion && !directAnswer ? (
        <div className="px-3 pb-3 pt-2 sm:px-6">
          <ComposerSurface.Shell>
            <ComposerSurface.Host>
              <div className={composerMainSurfaceClassName("flex items-end gap-2 px-2 py-1.5")}>
                {question.allowCustomAnswer !== false ? (
                  <textarea
                    rows={1}
                    className="max-h-36 min-h-9 w-full flex-1 resize-none bg-transparent px-2 py-1.5 text-sm leading-relaxed text-foreground outline-none placeholder:text-muted-foreground/70 disabled:opacity-50"
                    placeholder={gt`Your answer`}
                    aria-label={gt`Your answer`}
                    disabled={disabled}
                    value={draft.activePendingProgress?.customAnswer ?? ""}
                    onChange={(event) =>
                      handlers.onChangeActivePendingUserInputCustomAnswer(
                        question.id,
                        event.target.value,
                      )
                    }
                    onKeyDown={(event) => {
                      if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing)
                        return;
                      const blocked =
                        disabled ||
                        missing === questionIndex ||
                        (!draft.activePendingResolvedAnswers && missing === null);
                      if (blocked) return;
                      event.preventDefault();
                      handlers.onAdvanceActivePendingUserInput();
                    }}
                  />
                ) : (
                  <div className="flex-1" />
                )}
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        size="icon-sm"
                        aria-label={missing === null ? gt`Submit answers` : gt`Next question`}
                        disabled={
                          disabled ||
                          missing === questionIndex ||
                          (!draft.activePendingResolvedAnswers && missing === null)
                        }
                        onClick={handlers.onAdvanceActivePendingUserInput}
                      />
                    }
                  >
                    {missing === null ? (
                      <ArrowUpIcon className="size-4" aria-hidden="true" />
                    ) : (
                      <ArrowRightIcon className="size-4" aria-hidden="true" />
                    )}
                  </TooltipTrigger>
                  <TooltipPopup>
                    {missing === null ? gt`Submit answers` : gt`Next question`}
                  </TooltipPopup>
                </Tooltip>
              </div>
            </ComposerSurface.Host>
          </ComposerSurface.Shell>
        </div>
      ) : (
        <div className="px-3 pb-3 pt-2 sm:px-6">
          <ComposerSurface.Shell>
            <ComposerSurface.Host>
              <ChatComposer
                embedded
                onPromptEdit={NOOP}
                composerDraftTarget={ref}
                environmentId={environmentId}
                canOperateThread={allowed}
                attachmentUploadsCapabilityKnown={serverConfig !== null}
                supportsAttachmentUploads={serverConfig !== null}
                supportsQuestionAttachments={supportsQuestionAttachments}
                maxFileAttachmentBytes={maxFileAttachmentBytes}
                indirectUploadRoute={indirectRoute}
                routeKind="server"
                routeThreadRef={ref}
                draftId={null}
                multipleModelSelections={multipleModelSelections}
                supportsMultipleModels={false}
                onMultipleModelSelectionsChange={setMultipleModelSelections}
                activeThreadId={threadId}
                activeThread={thread}
                activeThreadRuns={[]}
                readPromptHistory={READ_EMPTY_PROMPT_HISTORY}
                forceExpandedOnMobile={false}
                projectSelectionRequired={false}
                phase="ready"
                canInterrupt={false}
                isSendBusy={sending}
                canResume={false}
                sendDisabledReason={allowed ? null : gt`This connection cannot change threads.`}
                isPreparingWorktree={false}
                canSteer={false}
                bannerItems={EMPTY_BANNERS}
                resumeCompactionTokens={null}
                keepFullHistory={false}
                onToggleKeepFullHistory={NOOP}
                environmentUnavailable={null}
                activePendingApproval={null}
                pendingApprovals={[]}
                onHeldRequestIdsChange={NOOP}
                pendingUserInputs={question ? handlers.pendingUserInputs : []}
                {...(question ? { cardsQuestionIndex: questionIndex } : {})}
                activePendingIsResponding={activePendingIsResponding}
                respondingRequestIds={handlers.respondingRequestIds}
                runtimeMode={draftRuntimeMode ?? thread.runtimeMode}
                lockedProvider={null}
                providerStatuses={providerStatuses as ServerProvider[]}
                providerCatalogKnown={serverConfig !== null}
                activeProjectDefaultModelSelection={project?.defaultModelSelection}
                activeThreadModelSelection={thread.modelSelection}
                activeProjectId={thread.projectId}
                projectName={project?.title}
                compactThreadUnavailable
                compactDisabled
                resolvedTheme={resolvedTheme}
                settings={settings}
                keybindings={keybindings}
                scriptKeybindings={serverConfig?.keybindings ?? DEFAULT_RESOLVED_KEYBINDINGS}
                getShortcutContext={DECK_SHORTCUT_CONTEXT}
                terminalOpen={false}
                gitCwd={gitCwd}
                pullRequestProjectId={null}
                pullRequestRepository={null}
                threadPullRequests={thread.pullRequests}
                onComposerOverlayHeightChange={NOOP}
                permissionsShownInStrip={false}
                promptRef={promptRef}
                composerImagesRef={composerImagesRef}
                composerFilesRef={composerFilesRef}
                composerTerminalContextsRef={composerTerminalContextsRef}
                composerRef={composerRef}
                onPageScrollKeyDown={RETURN_FALSE}
                onPageScrollKeyUp={NOOP}
                onPageScrollRelease={NOOP}
                editingQueuedAttachments={null}
                onRemoveEditingQueuedAttachment={NOOP}
                onCompactContext={NOOP}
                onSend={(event) => {
                  event?.preventDefault();
                  if (question) handlers.onAdvanceActivePendingUserInput();
                  else void send();
                }}
                onSteerNextQueuedMessage={RETURN_FALSE}
                threadOwesWork={RETURN_FALSE}
                onResume={NOOP}
                onInterrupt={NOOP}
                onSelectActivePendingUserInputOption={handlers.onSelectActivePendingUserInputOption}
                onAdvanceActivePendingUserInput={handlers.onAdvanceActivePendingUserInput}
                onDismissActivePendingUserInput={handlers.onDismissUserInput}
                onPreviousActivePendingUserInputQuestion={() => next(questionIndex - 1)}
                onChangeActivePendingUserInputCustomAnswer={
                  handlers.onChangeActivePendingUserInputCustomAnswer
                }
                onProviderModelSelect={(instanceId, model) => {
                  useComposerDraftStore
                    .getState()
                    .setModelSelection(ref, createModelSelection(instanceId, model), {
                      explicit: true,
                    });
                }}
                onOpenProviderSetup={NOOP}
                getModelDisabledReason={() => null}
                handleRuntimeModeChange={(mode: RuntimeMode) => {
                  useComposerDraftStore.getState().setRuntimeMode(ref, mode);
                }}
                focusComposer={() => composerRef.current?.focusAtEnd()}
                scheduleComposerFocus={() => composerRef.current?.focusAtEnd()}
                setThreadError={(_, error) => {
                  if (error) toastManager.add({ type: "error", title: error });
                }}
                onExpandImage={setImage}
                onFileOpen={NOOP}
              />
            </ComposerSurface.Host>
          </ComposerSurface.Shell>
          {image ? <ExpandedImageDialog preview={image} onClose={() => setImage(null)} /> : null}
        </div>
      )}
    </>
  );
}
