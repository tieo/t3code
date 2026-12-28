import { ThreadGuestPendingMessage } from "./ThreadGuestShareBar";
import { MessageAttachmentList } from "./ThreadFeed";
import { FilePreviewModal, type FilePreviewSource } from "../../components/ui/FilePreviewModal";
import { useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  attentionPage,
  createAttentionDeckAtom,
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
import { Keyboard, Pressable, ScrollView, View } from "react-native";
import { KeyboardAvoidingView, useKeyboardState } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ControlPill } from "../../components/ui/ControlPill";
import { uuidv4 } from "../../lib/uuid";
import { useEnvironmentScope } from "../../state/session";
import { useProject } from "../../state/entities";
import { enqueueThreadOutboxMessage } from "../../state/thread-outbox";
import { environmentThreadDetails, environmentThreadShells } from "../../state/threads";
import { useThreadRequests } from "../../state/use-selected-thread-requests";
import { useThreadListActions } from "../home/useThreadListActions";
import { PendingApprovalCard } from "./PendingApprovalCard";
import { PendingUserInputCard } from "./PendingUserInputCard";
import { useOpenLinkedThread } from "./useOpenLinkedThread";

export function CardsButton(props: { readonly scope?: ScopedThreadRef }) {
  const gt = useGT();
  const navigation = useNavigation();
  return (
    <Button
      label={gt`Cards`}
      icon="square.grid.2x2"
      onPress={() => navigation.navigate("Cards", props.scope ? { scope: props.scope } : {})}
    />
  );
}

export function CardsScreen({ route }: StaticScreenProps<{ scope?: ScopedThreadRef }>) {
  const navigation = useNavigation();
  const gt = useGT();
  const { bottom } = useSafeAreaInsets();
  const keyboard = useKeyboardState((s) => s.isVisible);
  const atom = useMemo(
    () =>
      createAttentionDeckAtom({
        threadShellsAtom: environmentThreadShells.threadShellsAtom,
        quietThreadAtom: environmentThreadDetails.quietThreadAtom,
        pendingRequestsAtom: environmentThreadDetails.pendingRequestsAtom,
        ...route.params,
      }),
    [route.params],
  );
  const deck = useAtomValue(atom);
  const [snoozed, setSnoozed] = useState(false);
  const [key, setKey] = useState<string | null>(null);
  const [replies, setReplies] = useState<Record<string, string>>({});
  const [previous, setPrevious] = useState(deck);
  const { card, items, index, snoozedCount } = attentionPage(deck, key, snoozed, previous);
  if (card && !deck.loading && card.key !== key) setKey(card.key);
  if (deck !== previous && !deck.loading) setPrevious(deck);
  const [expanded, setExpanded] = useState(false);
  const openThread = useOpenLinkedThread();
  const select = (i: number) => setKey(items.at(i % items.length)?.key ?? null);
  return (
    <KeyboardAvoidingView automaticOffset behavior="height" className="flex-1 bg-screen">
      <AppBar
        title={gt`Cards`}
        onClose={() => navigation.goBack()}
        closeAccessibilityLabel={gt`Close`}
      />
      <View
        className="w-full max-w-3xl self-center flex-1 px-3 gap-2"
        style={{ paddingBottom: keyboard ? 4 : bottom + 6 }}
      >
        <View className="flex-row items-center justify-between">
          <Button
            size="compact"
            tone="text"
            label={snoozed ? gt`Cards` : gt`Snoozed ${{ count: snoozedCount }}`}
            onPress={() => {
              setKey(null);
              setSnoozed(!snoozed);
            }}
          />
          {card ? (
            <View className="flex-row items-center gap-1">
              <ControlPill
                icon="chevron.left"
                accessibilityLabel={gt`Previous`}
                disabled={items.length < 2}
                onPress={() => select(index - 1)}
              />
              <Button
                size="compact"
                label={deck.loading ? gt`Loading…` : `${index + 1} / ${items.length}`}
                onPress={() => setExpanded(!expanded)}
              />
              <ControlPill
                icon="chevron.right"
                accessibilityLabel={gt`Next`}
                disabled={items.length < 2}
                onPress={() => select(index + 1)}
              />
            </View>
          ) : null}
        </View>
        {expanded && !keyboard && items.length > 1 ? (
          <ScrollView
            style={{ maxHeight: 134, flexGrow: 0 }}
            contentContainerClassName="flex-row flex-wrap gap-1"
          >
            {items.map((item) => (
              <Pressable
                key={item.key}
                accessibilityRole="button"
                accessibilityState={{ selected: item === card }}
                className={
                  item === card
                    ? "w-[49%] rounded-lg border border-primary bg-primary/10 px-2 py-3"
                    : "w-[49%] rounded-lg bg-card-alt px-2 py-3"
                }
                onPress={() => setKey(item.key)}
              >
                <Text textRole="footnote" numberOfLines={1}>
                  {item.kind === "question" ? item.preview : item.title}
                </Text>
              </Pressable>
            ))}
          </ScrollView>
        ) : null}
        {card ? (
          <>
            <Pressable
              accessibilityRole="link"
              onPress={() =>
                openThread({ environmentId: card.environmentId, threadId: card.threadId })
              }
            >
              <Text textRole="footnote" className="text-primary-text underline" numberOfLines={1}>
                {card.title}
              </Text>
            </Pressable>
            <CardBody
              key={card.key}
              card={card}
              reply={replies[card.key] ?? ""}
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
          </>
        ) : (
          <Text>
            {deck.loading ? gt`Loading…` : snoozed ? gt`No snoozed threads` : gt`All caught up`}
          </Text>
        )}
      </View>
    </KeyboardAvoidingView>
  );
}

function CardBody({
  card,
  reply,
  onReply,
  onQuestion,
}: {
  card: AttentionCard;
  reply: string;
  onReply: (text: string) => void;
  onQuestion: (index: number) => void;
}) {
  const gt = useGT();
  const actions = useThreadListActions();
  const [now] = useState(() => new Date().toISOString());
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
  const [sending, setSending] = useState(false);
  const [error, setError] = useState(false);
  const send = async () => {
    setSending(true);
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
    } finally {
      setSending(false);
    }
  };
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
          contentContainerClassName="gap-3"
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
            <>
              <Text selectable>{body}</Text>
              <AppTextInput
                className="rounded-xl bg-card-alt p-3 text-foreground"
                placeholder={gt`Reply`}
                value={reply}
                editable={canOperate && !sending}
                multiline
                onChangeText={onReply}
              />
              <Button
                label={gt`Send`}
                disabled={!reply.trim() || sending || !canOperate}
                onPress={() => void send()}
              />
              {error ? <Text>{gt`Could not send message`}</Text> : null}
            </>
          )}
        </ScrollView>
      )}
      {canOperate ? (
        <View className="flex-row justify-between items-center">
          {card.snoozed ? (
            <Button label={gt`Unsnooze`} onPress={() => void actions.unsnoozeThread(card.thread)} />
          ) : canSnooze(card.thread, { now }) ? (
            <Button
              tone="text"
              label={gt`Snooze thread`}
              onPress={() => void actions.snoozeThread(card.thread, INDEFINITE_SNOOZE_UNTIL)}
            />
          ) : null}
          {card.kind === "failure" || card.kind === "result" ? (
            <Button
              disabled={sending || !!reply.trim()}
              label={gt`Settle`}
              onPress={() => void actions.settleThread(card.thread)}
            />
          ) : null}
        </View>
      ) : null}
    </>
  );
}
