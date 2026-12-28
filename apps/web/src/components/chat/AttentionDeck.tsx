import { GuestPendingMessages } from "./GuestShareControls";
import { ExpandedImageDialog } from "./ExpandedImageDialog";
import type { ExpandedImagePreview } from "./ExpandedImagePreview";
import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import {
  type AttentionCard,
  type AttentionDeck,
  attentionPage,
  createAttentionDeckAtom,
  createAttentionTextAtom,
} from "@t3tools/client-runtime/state/attention-deck";
import { canSnooze } from "@t3tools/client-runtime/state/thread-settled";
import { nextMissingQuestion } from "@t3tools/client-runtime/state/pending-user-input";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { INDEFINITE_SNOOZE_UNTIL } from "@t3tools/contracts/settings";
import { useGT } from "gt-react";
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
} from "lucide-react";
import { useRef, useState } from "react";
import { useComposerDraftStore } from "~/composerDraftStore";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { useThreadActions } from "~/hooks/useThreadActions";
import { cn, newMessageId } from "~/lib/utils";
import { useEnvironment } from "~/state/environments";
import { useEnvironmentScope } from "~/state/session";
import {
  environmentThreadDetails,
  environmentThreadShells,
  startComposerTurn,
} from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { buildThreadRouteParams } from "~/threadRoutes";
import ChatMarkdown from "../ChatMarkdown";
import { Button } from "../ui/button";
import { Dialog, DialogPopup, DialogTitle } from "../ui/dialog";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { toastManager } from "../ui/toast";
import { ComposerPendingUserInputPanel } from "./ComposerPendingUserInputPanel";
import { ComposerSurface, composerMainSurfaceClassName } from "./ComposerSurface";
import { ApprovalCard } from "./TimelinePendingApprovalRow";
import { usePendingThreadRequests, usePendingUserInputDraft } from "./usePendingThreadRequests";

export default function AttentionDeckDialog({
  scope,
  onClose,
}: {
  scope?: ScopedThreadRef;
  onClose: () => void;
}) {
  const atom = createAttentionDeckAtom({
    threadShellsAtom: environmentThreadShells.threadShellsAtom,
    quietThreadAtom: environmentThreadDetails.quietThreadAtom,
    pendingRequestsAtom: environmentThreadDetails.pendingRequestsAtom,
    ...(scope ? { scope } : {}),
  });
  const deck = useAtomValue(atom);
  return <AttentionDeckView deck={deck} onClose={onClose} />;
}

export function AttentionDeckView({ deck, onClose }: { deck: AttentionDeck; onClose: () => void }) {
  const gt = useGT();
  const navigate = useNavigate();
  const [selected, setSelected] = useState<string | null>(null);
  const [snoozed, setSnoozed] = useState(false);
  const wide = useMediaQuery("lg");
  const [list, setList] = useState(false);
  const [replies, setReplies] = useState<Record<string, string>>({});
  const [previous, setPrevious] = useState(deck);
  const { card, items, index, snoozedCount } = attentionPage(deck, selected, snoozed, previous);
  if (card && !deck.loading && card.key !== selected) setSelected(card.key);
  if (deck !== previous && !deck.loading) setPrevious(deck);
  const choose = (item: AttentionCard | undefined) => {
    if (item) {
      setSelected(item.key);
      if (!wide) setList(false);
    }
  };
  const names = {
    question: gt`Question`,
    approval: gt`Approval`,
    failure: gt`Failed`,
    result: gt`Result`,
    input: gt`Input`,
    plan: gt`Plan`,
    guest: gt`Guest`,
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup variant="fullscreen" bottomStickOnMobile={false} showCloseButton={false}>
        <div className="shrink-0 pt-safe" />
        <header className="flex flex-wrap items-center gap-2 border-b px-3 py-2">
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={gt`Show list`}
            aria-expanded={wide ? !list : list}
            onClick={() => setList(!list)}
          >
            <ListIcon />
          </Button>
          <DialogTitle>{gt`Cards`}</DialogTitle>
          <div className="flex items-center gap-1">
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={gt`Previous`}
              disabled={index === 0}
              onClick={() => choose(items[index - 1])}
            >
              <ChevronLeftIcon />
            </Button>
            <span aria-live="polite" className="text-sm tabular-nums">
              {deck.loading ? gt`Loading…` : card ? `${index + 1} / ${items.length}` : "0 / 0"}
            </span>
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={gt`Next`}
              disabled={index + 1 >= items.length}
              onClick={() => choose(items[index + 1])}
            >
              <ChevronRightIcon />
            </Button>
          </div>
          <div className="ms-auto flex items-center gap-1">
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
                <ClockIcon />
                {snoozed ? gt`Open` : gt`Snoozed`}{" "}
                {snoozed ? deck.items.length - snoozedCount : snoozedCount}
              </Button>
            ) : null}
            <Button size="sm" variant="outline" onClick={onClose}>{gt`Close`}</Button>
          </div>
        </header>
        <div className="flex min-h-0 flex-1">
          <nav
            aria-label={gt`Cards`}
            className={cn(
              "min-h-0 overflow-y-auto border-e p-2",
              list ? "w-full lg:hidden" : "hidden w-72 shrink-0 lg:block",
            )}
          >
            {items.map((item) => (
              <button
                type="button"
                key={item.key}
                aria-current={card?.key === item.key}
                onClick={() => choose(item)}
                className="flex w-full flex-col gap-1 rounded-lg px-3 py-2 text-start hover:bg-accent aria-current:bg-primary/10"
              >
                <span className="text-xs text-muted-foreground">{names[item.kind]}</span>
                <span className="w-full truncate text-sm font-medium" dir="auto">
                  {item.title}
                </span>
                <span
                  className="line-clamp-2 text-xs text-muted-foreground wrap-anywhere"
                  dir="auto"
                >
                  {item.preview}
                </span>
              </button>
            ))}
          </nav>
          <div className={cn("flex min-w-0 flex-1 flex-col", list && "max-lg:hidden")}>
            {card ? (
              <CardDetail
                key={card.key}
                card={card}
                reply={replies[card.key] ?? ""}
                onReply={(text) => setReplies((old) => ({ ...old, [card.key]: text }))}
                next={(n) =>
                  choose(
                    items.find(
                      (item) =>
                        item.threadId === card.threadId &&
                        item.environmentId === card.environmentId &&
                        item.kind === "question" &&
                        item.requestId === card.requestId &&
                        item.questionIndex === n,
                    ),
                  )
                }
                onOpen={() => {
                  onClose();
                  void navigate({
                    to: "/$environmentId/$threadId",
                    params: buildThreadRouteParams(card),
                  });
                }}
              />
            ) : (
              <div className="m-auto text-muted-foreground">
                {deck.loading ? gt`Loading…` : gt`All caught up`}
              </div>
            )}
          </div>
        </div>
        <div className="shrink-0 pb-safe" />
      </DialogPopup>
    </Dialog>
  );
}

function CardDetail({
  card,
  reply,
  onReply,
  next,
  onOpen,
}: {
  card: AttentionCard;
  reply: string;
  onReply: (text: string) => void;
  next: (index: number) => void;
  onOpen: () => void;
}) {
  const gt = useGT();
  const { thread, environmentId, threadId, questionIndex, requests, requestId } = card;
  const ref = { environmentId, threadId };
  const text = useAtomValue(createAttentionTextAtom(card, environmentThreadDetails));
  const supportsQuestionAttachments = useEnvironment(environmentId)?.serverConfig != null;
  const allowed = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const { settleThread, snoozeThread, unsnoozeThread } = useThreadActions();
  const startTurn = useOrchestrationCommand(startComposerTurn);
  const [image, setImage] = useState<ExpandedImagePreview | null>(null);
  const [now] = useState(() => new Date().toISOString());
  const [sending, setSending] = useState(false);
  const promptRef = useRef("");
  const composerRef = useRef(null);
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
    deck: { questionIndex, next },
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
  const send = async () => {
    if (!allowed || sending || !reply.trim()) return;
    setSending(true);
    try {
      const result = await startTurn({
        environmentId,
        input: {
          threadId,
          message: { messageId: newMessageId(), role: "user", text: reply, attachments: [] },
          modelSelection: thread.modelSelection,
          runtimeMode: thread.runtimeMode,
          interactionMode: thread.interactionMode,
          createdAt: new Date().toISOString(),
        },
      });
      if (result._tag === "Success") onReply("");
    } catch (error) {
      toastManager.add({
        type: "error",
        title: gt`Could not update thread`,
        description: String(error),
      });
    }
    setSending(false);
  };
  const triage = async (action: "settle" | "snooze" | "wake") => {
    const result = await (action === "settle"
      ? settleThread(ref)
      : action === "snooze"
        ? snoozeThread(ref, INDEFINITE_SNOOZE_UNTIL)
        : unsnoozeThread(ref));
    if (result._tag === "Failure")
      toastManager.add({ type: "error", title: gt`Could not update thread` });
  };
  return (
    <>
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b px-4 py-2">
        <button
          type="button"
          className="min-w-0 flex-1 truncate text-start text-sm font-medium hover:underline"
          dir="auto"
          aria-label={`${gt`Open thread`} ${thread.title}`}
          onClick={onOpen}
        >
          {thread.title}
        </button>
        {card.snoozed ? (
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
        ) : canSnooze(thread, { now }) ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label={gt`Snooze thread`}
                  disabled={!allowed}
                  onClick={() => void triage("snooze")}
                />
              }
            >
              <AlarmClockIcon className="size-4" aria-hidden="true" />
            </TooltipTrigger>
            <TooltipPopup>{gt`Snooze thread`}</TooltipPopup>
          </Tooltip>
        ) : null}
        {card.kind === "result" || card.kind === "failure" ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label={gt`Settle`}
                  disabled={!allowed || sending || !!reply.trim()}
                  onClick={() => void triage("settle")}
                />
              }
            >
              <CircleCheckIcon className="size-4" aria-hidden="true" />
            </TooltipTrigger>
            <TooltipPopup>{gt`Settle`}</TooltipPopup>
          </Tooltip>
        ) : null}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto scrollbar-gutter-both">
        <div className="mx-auto w-full min-w-0 max-w-5xl px-3 py-4 wrap-anywhere sm:px-6">
          {input && question ? (
            <ComposerPendingUserInputPanel
              inDeck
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
          ) : (
            <ChatMarkdown
              text={text}
              threadRef={ref}
              cwd={thread.worktreePath ?? undefined}
              lineBreaks
              className="select-text wrap-anywhere"
            />
          )}
        </div>
      </div>
      {card.guest ? null : (
        <div className="px-3 pb-3 pt-2 sm:px-6">
          <ComposerSurface.Shell>
            <ComposerSurface.Host>
              <div className={composerMainSurfaceClassName("flex items-end gap-2 px-2 py-1.5")}>
                {question ? (
                  <>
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
                          if (
                            event.key !== "Enter" ||
                            event.shiftKey ||
                            event.nativeEvent.isComposing
                          )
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
                  </>
                ) : (
                  <>
                    <textarea
                      rows={1}
                      className="max-h-36 min-h-9 w-full flex-1 resize-none bg-transparent px-2 py-1.5 text-sm leading-relaxed text-foreground outline-none placeholder:text-muted-foreground/70 disabled:opacity-50"
                      placeholder={gt`Reply`}
                      aria-label={gt`Reply`}
                      value={reply}
                      disabled={!allowed || sending}
                      onChange={(event) => onReply(event.target.value)}
                      onKeyDown={(event) => {
                        if (
                          event.key !== "Enter" ||
                          event.shiftKey ||
                          event.nativeEvent.isComposing
                        )
                          return;
                        if (!allowed || sending || !reply.trim()) return;
                        event.preventDefault();
                        void send();
                      }}
                    />
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <Button
                            size="icon-sm"
                            aria-label={gt`Send`}
                            disabled={!allowed || sending || !reply.trim()}
                            onClick={() => void send()}
                          />
                        }
                      >
                        <ArrowUpIcon className="size-4" aria-hidden="true" />
                      </TooltipTrigger>
                      <TooltipPopup>{gt`Send`}</TooltipPopup>
                    </Tooltip>
                  </>
                )}
              </div>
            </ComposerSurface.Host>
          </ComposerSurface.Shell>
        </div>
      )}
    </>
  );
}
