import { ThreadGuestPendingMessage } from "./ThreadGuestShareBar";
import { MessageAttachmentList } from "./ThreadFeed";
import { FilePreviewModal, type FilePreviewSource } from "../../components/ui/FilePreviewModal";
import { useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  attentionCardLabel,
  attentionPage,
  createAttentionTextAtom,
  type AttentionCard,
} from "@t3tools/client-runtime/state/attention-deck";
import { canSnooze } from "@t3tools/client-runtime/state/thread-settled";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { INDEFINITE_SNOOZE_UNTIL } from "@t3tools/contracts/settings";
import { CommandId, MessageId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT } from "gt-react-native";
import { useMemo, useState } from "react";
import { Keyboard, ScrollView, useWindowDimensions, View } from "react-native";
import { KeyboardAvoidingView, useKeyboardState } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { ComposerSurface } from "../../components/ComposerSurface";
import { AppBar } from "../../components/ui/AppBar";
import type { AppBarAction, AppBarMenuItem } from "../../components/ui/AppBar.types";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { ControlPill } from "../../components/ui/ControlPill";
import { uuidv4 } from "../../lib/uuid";
import { useEnvironmentScope } from "../../state/session";
import { useProject } from "../../state/entities";
import { enqueueThreadOutboxMessage } from "../../state/thread-outbox";
import { cardsDeckAtom } from "../../state/attention-deck";
import { environmentThreadDetails } from "../../state/threads";
import { useThreadRequests } from "../../state/use-selected-thread-requests";
import { useThreadListActions } from "../home/useThreadListActions";
import { PendingApprovalCard } from "./PendingApprovalCard";
import { CardMarkdown, PendingUserInputCard } from "./PendingUserInputCard";
import { useOpenLinkedThread } from "./useOpenLinkedThread";

export function CardsScreen({ route }: StaticScreenProps<{ scope?: ScopedThreadRef }>) {
  const navigation = useNavigation();
  const gt = useGT();
  const { width } = useWindowDimensions();
  const { bottom } = useSafeAreaInsets();
  const keyboard = useKeyboardState((s) => s.isVisible);
  const scope = route.params?.scope;
  const deck = useAtomValue(useMemo(() => cardsDeckAtom(scope), [scope]));
  const actions = useThreadListActions();
  const [now] = useState(() => new Date().toISOString());
  const [snoozed, setSnoozed] = useState(false);
  const [key, setKey] = useState<string | null>(null);
  const [replies, setReplies] = useState<Record<string, string>>({});
  const [sendingKey, setSendingKey] = useState<string | null>(null);
  const [previous, setPrevious] = useState(deck);
  const { card, items, index, snoozedCount } = attentionPage(deck, key, snoozed, previous);
  if (card && !deck.loading && card.key !== key) setKey(card.key);
  if (deck !== previous && !deck.loading) setPrevious(deck);
  const openThread = useOpenLinkedThread();
  const canOperate = useEnvironmentScope(
    card?.environmentId ?? null,
    AuthOrchestrationOperateScope,
  );
  const select = (i: number) => setKey(items.at(i % items.length)?.key ?? null);
  const currentReply = card ? (replies[card.key] ?? "") : "";
  const isSending = card !== null && sendingKey === card.key;

  const barActions: AppBarAction[] = [];
  const isResultOrFailure = card !== null && (card.kind === "failure" || card.kind === "result");
  if (card && canOperate && isResultOrFailure) {
    barActions.push({
      icon: "checkmark",
      accessibilityLabel: gt`Settle`,
      disabled: isSending || !!currentReply.trim(),
      onPress: () => void actions.settleThread(card.thread),
    });
  }
  if (card && items.length > 1) {
    barActions.push(
      {
        icon: "chevron.left",
        accessibilityLabel: gt`Previous`,
        overflowOnly: isResultOrFailure && canOperate,
        onPress: () => select(index - 1),
      },
      {
        icon: "chevron.right",
        accessibilityLabel: gt`Next`,
        onPress: () => select(index + 1),
      },
    );
  }
  if (card && canOperate) {
    if (card.snoozed) {
      barActions.push({
        icon: "clock",
        accessibilityLabel: gt`Unsnooze`,
        overflowOnly: items.length > 1,
        onPress: () => void actions.unsnoozeThread(card.thread),
      });
    } else if (canSnooze(card.thread, { now })) {
      barActions.push({
        icon: "clock",
        accessibilityLabel: gt`Snooze thread`,
        overflowOnly: items.length > 1,
        onPress: () => void actions.snoozeThread(card.thread, INDEFINITE_SNOOZE_UNTIL),
      });
    }
  }

  const menuItems: AppBarMenuItem[] = [];
  if (card) {
    menuItems.push({
      id: "open-thread",
      title: gt`Open thread`,
      icon: "arrow.up.right",
      onPress: () => openThread({ environmentId: card.environmentId, threadId: card.threadId }),
    });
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
      inline: true,
      items: items.map((item) => ({
        id: item.key,
        title: attentionCardLabel(item),
        selected: item === card,
        onPress: () => setKey(item.key),
      })),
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
            reply={currentReply}
            sending={isSending}
            onSending={(next) => setSendingKey(next ? card.key : null)}
            onReply={(text) => setReplies((current) => ({ ...current, [card.key]: text }))}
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
  reply,
  sending,
  onSending,
  onReply,
  onQuestion,
}: {
  card: AttentionCard;
  reply: string;
  sending: boolean;
  onSending: (sending: boolean) => void;
  onReply: (text: string) => void;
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
    useMemo(() => createAttentionTextAtom(card, environmentThreadDetails), [card]),
  );
  const [preview, setPreview] = useState<FilePreviewSource | null>(null);
  const [error, setError] = useState(false);
  const send = async () => {
    onSending(true);
    setError(false);
    try {
      await enqueueThreadOutboxMessage({
        environmentId: card.environmentId,
        threadId: card.threadId,
        commandId: CommandId.make(uuidv4()),
        messageId: MessageId.make(uuidv4()),
        text: reply.trim(),
        attachments: [],
        dispatchMode: "queue",
        createdAt: new Date().toISOString(),
      });
      onReply("");
    } catch {
      setError(true);
    }
    onSending(false);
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
          ) : (
            <CardMarkdown
              markdown={body}
              environmentId={card.environmentId}
              threadId={card.threadId}
              workspaceRoot={card.thread.worktreePath ?? project?.workspaceRoot ?? null}
              preserveSoftBreaks
            />
          )}
        </ScrollView>
      )}
      {showReplyComposer ? (
        <View className="gap-1">
          {error ? <Text textRole="footnote">{gt`Could not send message`}</Text> : null}
          <ComposerSurface
            style={{ borderRadius: 24, paddingLeft: 14, paddingRight: 6, paddingVertical: 6 }}
          >
            <View className="flex-row items-end gap-2">
              <AppTextInput
                className="min-h-10 max-h-28 flex-1 border-0 bg-transparent px-1 py-2 text-foreground"
                placeholder={gt`Reply`}
                value={reply}
                editable={canOperate && !sending}
                multiline
                onChangeText={onReply}
              />
              <ControlPill
                icon="arrow.up"
                variant="primary"
                accessibilityLabel={gt`Send`}
                disabled={!reply.trim() || sending || !canOperate}
                onPress={() => void send()}
              />
            </View>
          </ComposerSurface>
        </View>
      ) : null}
    </>
  );
}
