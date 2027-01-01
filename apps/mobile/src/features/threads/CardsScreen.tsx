import { threadTitleSnoozes } from "@t3tools/client-runtime/state/thread-list";
import * as Dialog from "../../components/ui/Dialog";
import { appAtomRegistry } from "../../state/atom-registry";
import { serverEnvironment } from "../../state/server";
import { CustomSnoozeSheet } from "./CustomSnoozeSheet";
import { LegendList } from "@legendapp/list/react-native";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { ThreadGuestPendingMessage } from "./ThreadGuestShareBar";
import { MessageAttachmentList } from "./ThreadFeed";
import { FilePreviewModal, type FilePreviewSource } from "../../components/ui/FilePreviewModal";
import { useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  attentionCardLabel,
  attentionCardPreview,
  cardKinds,
  attentionPage,
  createAttentionBodyAtom,
  type AttentionCard,
  type AttentionDeckFilter,
} from "@t3tools/client-runtime/state/attention-deck";
import { canSnooze } from "@t3tools/client-runtime/state/thread-settled";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT, useMessages } from "gt-react-native";
import { useMemo, useState } from "react";
import { Modal, Pressable, Keyboard, ScrollView, useWindowDimensions, View } from "react-native";
import { KeyboardAvoidingView, useKeyboardState } from "react-native-keyboard-controller";
import { useSharedValue } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppBar } from "../../components/ui/AppBar";
import type { AppBarAction, AppBarMenuItem } from "../../components/ui/AppBar.types";
import { AppText as Text } from "../../components/ui/AppText";
import { useEnvironmentScope } from "../../state/session";
import { useProject } from "../../state/entities";
import { cardsDeckAtom } from "../../state/attention-deck";
import { environmentThreadDetails, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useThreadComposerState } from "../../state/use-thread-composer-state";
import { useThreadSelection } from "../../state/use-thread-selection";
import { useThreadRequests } from "../../state/use-selected-thread-requests";
import { useThreadListActions } from "../home/useThreadListActions";
import { ComposerPopoverHost } from "./ComposerPopoverHost";
import { PendingApprovalCard } from "./PendingApprovalCard";
import { CardMarkdown, PendingUserInputCard } from "./PendingUserInputCard";
import { ThreadComposer } from "./ThreadComposer";
import { useOpenLinkedThread } from "./useOpenLinkedThread";

const NO_SIDE_CHAT = async () => false;

export function CardsScreen({
  route,
}: StaticScreenProps<{ scope?: ScopedThreadRef; filter?: AttentionDeckFilter | undefined }>) {
  const navigation = useNavigation();
  const gt = useGT();
  const m = useMessages();
  const [list, setList] = useState(false);
  const { width } = useWindowDimensions();
  const { bottom } = useSafeAreaInsets();
  const keyboard = useKeyboardState((s) => s.isVisible);
  const scope = route.params?.scope;
  const filter = route.params?.filter;
  const deck = useAtomValue(useMemo(() => cardsDeckAtom(scope, filter), [scope, filter]));
  const actions = useThreadListActions();
  const [now] = useState(() => new Date().toISOString());
  const [snoozed, setSnoozed] = useState(false);
  const [key, setKey] = useState<string | null>(null);
  const [previous, setPrevious] = useState(deck);
  const { card, items, index, snoozedCount } = attentionPage(deck, key, snoozed, previous);
  if (list && items.length <= 1 && !deck.loading) setList(false);
  if (card && !deck.loading && card.key !== key) setKey(card.key);
  if (deck !== previous && !deck.loading) setPrevious(deck);
  const openThread = useOpenLinkedThread();
  const canOperate = useEnvironmentScope(
    card?.environmentId ?? null,
    AuthOrchestrationOperateScope,
  );
  const select = (i: number) => setKey(items.at(i % items.length)?.key ?? null);

  const [customSnoozeKey, setCustomSnoozeKey] = useState<string | null>(null);
  const openSnooze = (target: AttentionCard) => {
    if (target.snoozed) {
      void actions.unsnoozeThread(target.thread);
      return;
    }
    const presets =
      appAtomRegistry.get(serverEnvironment.configValueAtom(target.environmentId))?.settings
        .snoozePresets ?? DEFAULT_UNIFIED_SETTINGS.snoozePresets;
    void Dialog.choose(gt`Snooze until`, [
      ...threadTitleSnoozes(new Date(), presets, m).map(({ title, subtitle, pick }) => ({
        text: [title, subtitle].filter(Boolean).join(" · "),
        onPress: () => {
          const until = pick();
          if (until) void actions.snoozeThread(target.thread, until);
          else
            Dialog.alert(
              gt`Could not snooze thread`,
              gt`That snooze time has passed. Choose another time.`,
            );
        },
      })),
      {
        text: gt({ context: "custom snooze time" })`Custom…`,
        onPress: () => setCustomSnoozeKey(target.key),
      },
    ]);
  };

  const isResult = card !== null && card.kind === "result";
  const canSnoozeCard =
    card !== null && canOperate && (card.snoozed || canSnooze(card.thread, { now }));

  // Keep Android AppBar to at most 2 inline actions so none collapse into a stray overflow menu.
  const barActions: AppBarAction[] = [];
  if (card && canOperate && isResult) {
    if (canSnoozeCard) {
      barActions.push({
        icon: "clock",
        accessibilityLabel: card.snoozed ? gt`Unsnooze` : gt`Snooze thread`,
        onPress: () => openSnooze(card),
      });
    }
    barActions.push({
      icon: "checkmark",
      accessibilityLabel: gt`Settle`,
      onPress: () => void actions.settleThread(card.thread),
    });
  } else if (card && items.length > 1) {
    barActions.push(
      {
        icon: "chevron.left",
        accessibilityLabel: gt`Previous`,
        onPress: () => select(index - 1),
      },
      {
        icon: "chevron.right",
        accessibilityLabel: gt`Next`,
        onPress: () => select(index + 1),
      },
    );
  } else if (card && canSnoozeCard) {
    barActions.push({
      icon: "clock",
      accessibilityLabel: card.snoozed ? gt`Unsnooze` : gt`Snooze thread`,
      onPress: () => openSnooze(card),
    });
  }

  const menuItems: AppBarMenuItem[] = [];
  if (card) {
    menuItems.push({
      id: "open-thread",
      title: gt`Open thread`,
      icon: "arrow.up.right",
      onPress: () => openThread({ environmentId: card.environmentId, threadId: card.threadId }),
    });
    if (isResult && items.length > 1) {
      menuItems.push(
        {
          id: "next-card",
          title: gt`Next`,
          icon: "chevron.right",
          onPress: () => select(index + 1),
        },
        {
          id: "prev-card",
          title: gt`Previous`,
          icon: "chevron.left",
          onPress: () => select(index - 1),
        },
      );
    }
    if (!isResult && items.length > 1 && canSnoozeCard) {
      menuItems.push({
        id: "snooze-card",
        title: card.snoozed ? gt`Unsnooze` : gt`Snooze thread`,
        icon: "clock",
        onPress: () => openSnooze(card),
      });
    }
  }
  if (snoozedCount > 0 || snoozed) {
    menuItems.push({
      id: "toggle-snoozed",
      title: snoozed ? gt`Cards` : gt`Snoozed ${{ count: snoozedCount }}`,
      icon: "clock",
      onPress: () => {
        setKey(null);
        setSnoozed(!snoozed);
      },
    });
  }
  if (items.length > 1) {
    menuItems.push({
      id: "cards-list",
      title: gt`Cards`,
      icon: "square.grid.2x2",
      onPress: () => {
        Keyboard.dismiss();
        setList(true);
      },
    });
  }

  const subtitle = card
    ? deck.loading
      ? gt`Loading…`
      : snoozed
        ? `${gt`Snoozed`} · ${index + 1} / ${items.length}`
        : `${index + 1} / ${items.length}`
    : null;

  return (
    <KeyboardAvoidingView automaticOffset behavior="height" className="flex-1 bg-screen">
      {list && (
        <Modal
          onRequestClose={() => setList(false)}
          supportedOrientations={["portrait", "landscape"]}
        >
          <View className="flex-1 bg-screen">
            <AppBar
              title={gt`Cards`}
              onClose={() => setList(false)}
              closeAccessibilityLabel={gt`Close`}
            />
            <LegendList
              renderScrollComponent={NativeScrollView}
              className="flex-1"
              extraData={{ selectedKey: card?.key, m }}
              estimatedItemSize={104}
              data={items}
              keyExtractor={(item) => item.key}
              contentContainerStyle={{ padding: 8, paddingBottom: bottom + 8 }}
              renderItem={({ item }) => {
                const kind = cardKinds[item.kind];
                const label = attentionCardLabel(item);
                const selected = item === card;
                const result = item.kind === "result";
                const action = item.kind === "input" || item.kind === "approval";
                return (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ selected }}
                    accessibilityLabel={[m(kind.label), attentionCardPreview(item), item.title]
                      .filter(Boolean)
                      .join(" · ")}
                    onPress={() => {
                      setKey(item.key);
                      setList(false);
                    }}
                    className={
                      selected
                        ? "mb-1 rounded-lg border border-primary/30 bg-primary/10 px-3 py-2.5 gap-1.5"
                        : "mb-1 rounded-lg border border-transparent px-3 py-2.5 gap-1.5 active:bg-primary/10"
                    }
                  >
                    <View className="flex-row items-center gap-1.5">
                      <SymbolView
                        name={kind.symbol}
                        size={16}
                        tintColorClassName={
                          result
                            ? "accent-adaptive-emerald-700-300"
                            : action
                              ? "accent-warning-foreground"
                              : "accent-primary-text"
                        }
                      />
                      <Text
                        className={
                          result
                            ? "text-xs font-t3-bold text-adaptive-emerald-700-300"
                            : action
                              ? "text-xs font-t3-bold text-warning-foreground"
                              : "text-xs font-t3-bold text-primary-text"
                        }
                      >
                        {m(kind.label)}
                      </Text>
                    </View>
                    <Text className="text-sm font-t3-medium text-foreground" numberOfLines={4}>
                      {label}
                    </Text>
                    {label !== item.title && (
                      <View className="flex-row items-start gap-1.5">
                        <SymbolView
                          name="bubble.left.and.bubble.right"
                          size={14}
                          tintColorClassName="accent-foreground-muted"
                        />
                        <Text
                          className="flex-1 text-xs text-foreground-secondary"
                          numberOfLines={2}
                        >
                          {item.title}
                        </Text>
                      </View>
                    )}
                  </Pressable>
                );
              }}
            />
          </View>
        </Modal>
      )}
      {card && canOperate && customSnoozeKey === card.key && canSnoozeCard && !card.snoozed ? (
        <CustomSnoozeSheet
          onClose={() => setCustomSnoozeKey(null)}
          onSnooze={(until) => void actions.snoozeThread(card.thread, until)}
        />
      ) : null}
      <AppBar
        title={card ? card.title : gt`Cards`}
        subtitle={subtitle}
        titleMenu={menuItems.length > 0 ? { items: menuItems, paneWidth: width } : undefined}
        actions={barActions}
        onClose={() => navigation.goBack()}
        closeAccessibilityLabel={gt`Close`}
      />
      <View
        className="w-full max-w-3xl self-center flex-1 px-4 pt-2 gap-3"
        style={{ paddingBottom: keyboard ? 6 : bottom + 8 }}
      >
        {card ? (
          <CardBody
            key={card.key}
            card={card}
            onQuestion={(questionIndex) => {
              const target = items.find(
                (item) =>
                  item.threadId === card.threadId &&
                  item.environmentId === card.environmentId &&
                  item.requestId === card.requestId &&
                  item.kind === "question" &&
                  item.questionIndex === questionIndex,
              );
              if (target) setKey(target.key);
            }}
          />
        ) : (
          <View className="flex-1 items-center justify-center">
            <Text className="text-foreground-secondary">
              {deck.loading ? gt`Loading…` : snoozed ? gt`No snoozed threads` : gt`All caught up`}
            </Text>
          </View>
        )}
      </View>
    </KeyboardAvoidingView>
  );
}

function CardBody({
  card,
  onQuestion,
}: {
  card: AttentionCard;
  onQuestion: (index: number) => void;
}) {
  const gt = useGT();
  const project = useProject({
    environmentId: card.environmentId,
    projectId: card.thread.projectId,
  });
  const canOperate = useEnvironmentScope(card.environmentId, AuthOrchestrationOperateScope);
  const requests = useThreadRequests(card.thread, card.requests, card.requestId);
  const question = requests.activePendingUserInput;
  const approval = card.requests?.approvals.find((item) => item.requestId === card.requestId);
  const body = useAtomValue(
    useMemo(() => createAttentionBodyAtom(card, environmentThreadDetails), [card]),
  );
  const [preview, setPreview] = useState<FilePreviewSource | null>(null);
  const selection = useThreadSelection(card);
  const composer = useThreadComposerState({
    threadRef: card,
    startSideChat: NO_SIDE_CHAT,
  });
  const interruptThreadTurn = useAtomCommand(threadEnvironment.interruptTurn, "thread interrupt");
  const resumeThreadQueue = useAtomCommand(threadEnvironment.resumeThreadQueue, {
    label: "resume queue",
    reportFailure: false,
  });
  const popoverHeight = useSharedValue(0);
  const thread = selection.selectedThread ?? card.thread;
  const selectedThreadWithDraftSettings = {
    ...thread,
    modelSelection: composer.modelSelection ?? thread.modelSelection,
    runtimeMode: composer.runtimeMode ?? thread.runtimeMode,
    interactionMode: composer.interactionMode ?? thread.interactionMode,
  };
  const showReplyComposer =
    !(card.kind === "question" && question) &&
    !card.guest &&
    !(card.kind === "approval" && approval);

  return (
    <>
      {card.kind === "question" && question ? (
        <PendingUserInputCard
          environmentId={card.environmentId}
          threadId={card.threadId}
          workspaceRoot={card.thread.worktreePath ?? project?.workspaceRoot ?? null}
          canOperateThread={canOperate}
          pendingUserInput={question}
          questionIndex={card.questionIndex}
          onQuestion={onQuestion}
          drafts={requests.activePendingUserInputDrafts}
          answers={requests.activePendingUserInputAnswers}
          respondingUserInputId={requests.respondingUserInputId}
          onSelectOption={requests.onSelectUserInputOption}
          onChangeCustomAnswer={requests.onChangeUserInputCustomAnswer}
          onSubmit={requests.onSubmitUserInput}
          onDismiss={requests.onDismissUserInput}
        />
      ) : (
        <ScrollView
          className="flex-1"
          keyboardShouldPersistTaps="handled"
          contentContainerClassName="gap-3 pb-2"
        >
          {card.guest ? (
            <>
              <ThreadGuestPendingMessage
                threadRef={card}
                guestName={card.guest.name ?? gt`Guest`}
                message={card.guest.message}
                bubbleMaxWidth="100%"
                renderAttachments={(attachments) => (
                  <MessageAttachmentList
                    attachments={attachments}
                    environmentId={card.environmentId}
                    onPressPreview={setPreview}
                    onPlaybackStart={Keyboard.dismiss}
                  />
                )}
              />
              <FilePreviewModal source={preview} onRequestClose={() => setPreview(null)} />
            </>
          ) : card.kind === "approval" && approval ? (
            <PendingApprovalCard
              environmentId={card.environmentId}
              canOperateThread={canOperate}
              approval={approval}
              respondingApprovalId={requests.respondingApprovalId}
              onRespond={requests.onRespondToApproval}
            />
          ) : body.status === "loading" ? (
            <Text className="text-sm text-foreground-secondary">{gt`Loading…`}</Text>
          ) : body.status === "missing" ? (
            <Text className="text-sm text-foreground-secondary">
              {gt`Message unavailable here. Open the thread to inspect it.`}
            </Text>
          ) : (
            <CardMarkdown
              markdown={body.text}
              environmentId={card.environmentId}
              threadId={card.threadId}
              workspaceRoot={card.thread.worktreePath ?? project?.workspaceRoot ?? null}
              preserveSoftBreaks
            />
          )}
        </ScrollView>
      )}
      {showReplyComposer ? (
        <ComposerPopoverHost hidden={false} inFlow popoverHeight={popoverHeight}>
          <ThreadComposer
            canOperateThread={canOperate}
            placeholder={gt`Ask anything`}
            connectionState={selection.selectedEnvironmentRuntime?.connectionState ?? "connected"}
            environmentLabel={selection.selectedEnvironmentConnection?.environmentLabel ?? null}
            selectedThread={selectedThreadWithDraftSettings}
            compactBeforeSend={composer.compactBeforeSend ?? null}
            hasCompactableConversation={false}
            offersSideChat={false}
            serverConfig={selection.selectedEnvironmentRuntime?.serverConfig ?? null}
            queueCount={composer.selectedThreadQueueCount}
            activeThreadBusy={composer.activeThreadBusy}
            redirectsApproval={false}
            canStopThread={canOperate && composer.interruptibleRunId !== null}
            environmentId={card.environmentId}
            projectCwd={card.thread.worktreePath ?? project?.workspaceRoot ?? null}
            draftKey={composer.composerDraftKey ?? undefined}
            followUpBehavior={composer.followUpBehavior}
            canSteerActiveTurn={composer.canSteerActiveTurn}
            hidden={false}
            bottomInset={0}
            onChangeDraftMessage={composer.onChangeDraftMessage}
            onPickDraftMedia={composer.onPickDraftMedia}
            onPickDraftFiles={composer.onPickDraftFiles}
            onNativePasteImages={composer.onNativePasteImages}
            onNativePasteText={composer.onNativePasteText}
            onRemoveDraftImage={composer.onRemoveDraftImage}
            onStopThread={() => {
              if (composer.interruptibleRunId !== null) {
                void interruptThreadTurn({
                  environmentId: card.environmentId,
                  input: {
                    threadId: card.threadId,
                    runId: composer.interruptibleRunId,
                  },
                });
              }
            }}
            onResumeQueue={
              composer.queueHeld
                ? async () => {
                    await resumeThreadQueue({
                      environmentId: card.environmentId,
                      input: { threadId: card.threadId },
                    });
                  }
                : null
            }
            onSendMessage={(followUp, stillSendable) =>
              composer.onSendMessage(
                followUp,
                stillSendable ? async () => stillSendable() : undefined,
              )
            }
            onShowUsageLimits={() => {}}
            canSwitchProvider={composer.canSwitchThreadProvider}
          />
        </ComposerPopoverHost>
      ) : null}
    </>
  );
}
