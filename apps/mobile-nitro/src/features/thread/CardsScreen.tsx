import { GuestMessageContent } from "./Timeline.tsx";
import { useAtomMount, useAtomValue } from "@effect/atom-react";
import {
  attentionPage,
  createAttentionDeckAtom,
  createAttentionTextAtom,
  type AttentionCard,
} from "@t3tools/client-runtime/state/attention-deck";
import { canSnooze } from "@t3tools/client-runtime/state/thread-settled";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { INDEFINITE_SNOOZE_UNTIL } from "@t3tools/contracts/settings";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";
import { useMemo, useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { ScrollView, ScrollViewContent, Text, View } from "nitro-ui-renderer";
import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import {
  environmentThreadDetails,
  environmentThreadShells,
  sendMessage,
} from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { KeyboardInset } from "../../ui/KeyboardInset.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useBottomInset } from "../../ui/bottomInsets.ts";
import { useSafeArea } from "../../ui/safeArea.ts";
import { useTheme } from "../../ui/theme.ts";
import { settleThread, snoozeThread, unsnoozeThread } from "../home/threadListActions.ts";
import { PendingApprovalCard, PendingUserInputCard, RequestField } from "./RequestCards.tsx";

export function CardsButton(props: { scope: ScopedThreadRef }) {
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const m = useMessages();
  return (
    <Button
      fullWidth
      label={m(msg("Cards"))}
      icon="square.stack.3d.up"
      onPress={() => navigation.push("Cards", props.scope)}
    />
  );
}

export function CardsScreen() {
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const scope = useRoute().params as DetailRoutes["Cards"];
  const m = useMessages();
  const theme = useTheme();
  const insets = useSafeArea("top", "left", "right");
  const bottom = useBottomInset();
  const atom = useMemo(
    () =>
      createAttentionDeckAtom({
        threadShellsAtom: environmentThreadShells.threadShellsAtom,
        quietThreadAtom: environmentThreadDetails.quietThreadAtom,
        pendingRequestsAtom: environmentThreadDetails.pendingRequestsAtom,
        ...(scope ? { scope } : {}),
      }),
    [scope],
  );
  const deck = useAtomValue(atom);
  const [now] = useState(() => new Date().toISOString());
  const [snoozed, setSnoozed] = useState(false);
  const [key, setKey] = useState<string | null>(null);
  const [replies, setReplies] = useState<Record<string, string>>({});
  const [previous, setPrevious] = useState(deck);
  const { card, items, index, snoozedCount } = attentionPage(deck, key, snoozed, previous);
  if (card && !deck.loading && card.key !== key) setKey(card.key);
  if (deck !== previous && !deck.loading) setPrevious(deck);
  const [expanded, setExpanded] = useState(false);
  const select = (i: number) => setKey(items.at(i % items.length)?.key ?? null);
  const canOperate = useEnvironmentScope(
    card?.environmentId ?? null,
    AuthOrchestrationOperateScope,
  );
  const question = card?.requests?.userInputs.find((item) => item.requestId === card.requestId);
  const approval = card?.requests?.approvals.find((item) => item.requestId === card.requestId);
  return (
    <View
      layout={{
        flex: 1,
        paddingTop: insets.top,
        paddingBottom: bottom + 6,
        paddingLeft: insets.left + 12,
        paddingRight: insets.right + 12,
        gap: 8,
      }}
      style={{ background: theme.screen }}
    >
      <NavigationBar
        title={{ text: m(msg("Cards")) }}
        actions={{
          items: [{ id: "close", title: m(msg("Close")), systemImage: "xmark" }],
          onSelect: () => navigation.goBack(),
        }}
      />
      <View
        layout={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}
      >
        <Button
          compact
          tone="text"
          label={snoozed ? m(msg("Cards")) : m(msg`Snoozed ${{ count: snoozedCount }}`)}
          onPress={() => {
            setKey(null);
            setSnoozed(!snoozed);
          }}
        />
        {card ? (
          <View layout={{ flexDirection: "row", alignItems: "center" }}>
            <Pressable
              layout={{ padding: 12 }}
              accessibilityTitle={m(msg("Previous"))}
              onPress={() => select(index - 1)}
            >
              <Icon name="chevron.left" size={16} color={theme.icon} />
            </Pressable>
            <Button
              compact
              label={deck.loading ? m(msg("Loading…")) : `${index + 1} / ${items.length}`}
              onPress={() => setExpanded(!expanded)}
            />
            <Pressable
              layout={{ padding: 12 }}
              accessibilityTitle={m(msg("Next"))}
              onPress={() => select(index + 1)}
            >
              <Icon name="chevron.right" size={16} color={theme.icon} />
            </Pressable>
          </View>
        ) : null}
      </View>
      {expanded && items.length > 1 ? (
        <ScrollView
          contentInsetAdjustmentBehavior="never"
          layout={{ height: Math.min(3, Math.ceil(items.length / 2)) * 46 }}
        >
          <ScrollViewContent layout={{ gap: 4 }}>
            {items.map((item, i) =>
              i % 2 === 0 ? (
                <View key={item.key} layout={{ flexDirection: "row", gap: 4 }}>
                  {items.slice(i, i + 2).map((entry) => (
                    <Pressable
                      key={entry.key}
                      layout={{
                        flex: 1,
                        height: 42,
                        justifyContent: "center",
                        padding: 8,
                        borderWidth: 1,
                      }}
                      style={{
                        background: theme.cardAlt,
                        cornerRadius: 8,
                        borderColor: entry === card ? theme.primaryText : theme.border,
                      }}
                      onPress={() => {
                        setKey(entry.key);
                        setExpanded(false);
                      }}
                    >
                      <Text
                        fontSize={13}
                        numberOfLines={1}
                        color={entry === card ? theme.primaryText : theme.foreground}
                      >
                        {entry.kind === "question" ? entry.preview : entry.title}
                      </Text>
                    </Pressable>
                  ))}
                </View>
              ) : null,
            )}
          </ScrollViewContent>
        </ScrollView>
      ) : null}
      {card ? (
        <>
          <Pressable
            onPress={() =>
              navigation.push("Thread", {
                environmentId: card.environmentId,
                threadId: card.threadId,
                title: card.title,
                subtitle: "",
              })
            }
          >
            <Text fontSize={14} color={theme.primaryText} numberOfLines={1}>
              {card.title}
            </Text>
          </Pressable>
          <KeyboardInset key={card.key} layout={{ flex: 1 }}>
            {card.kind === "question" && question ? (
              <PendingUserInputCard
                threadRef={card}
                request={question}
                canOperate={canOperate}
                questionIndex={card.questionIndex}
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
              <ScrollView layout={{ flex: 1 }} contentInsetAdjustmentBehavior="never">
                <ScrollViewContent layout={{ gap: 12 }}>
                  {card.guest ? (
                    <GuestMessageContent
                      threadRef={card}
                      guestName={card.guest.name ?? m(msg("Guest"))}
                      message={card.guest.message}
                    />
                  ) : card.kind === "approval" && approval ? (
                    <PendingApprovalCard
                      threadRef={card}
                      approval={approval}
                      canOperate={canOperate}
                    />
                  ) : (
                    <Reply
                      card={card}
                      canOperate={canOperate}
                      reply={replies[card.key] ?? ""}
                      onReply={(text) =>
                        setReplies((current) => ({ ...current, [card.key]: text }))
                      }
                    />
                  )}
                </ScrollViewContent>
              </ScrollView>
            )}
            <View layout={{ flexDirection: "row", justifyContent: "space-between" }}>
              {canOperate &&
                (card.snoozed ? (
                  <Button
                    label={m(msg("Unsnooze"))}
                    onPress={() => void unsnoozeThread(card.thread)}
                  />
                ) : canSnooze(card.thread, { now }) ? (
                  <Button
                    tone="text"
                    label={m(msg("Snooze thread"))}
                    onPress={() => void snoozeThread(card.thread, INDEFINITE_SNOOZE_UNTIL)}
                  />
                ) : null)}
            </View>
          </KeyboardInset>
        </>
      ) : (
        <Text fontSize={16} color={theme.foreground}>
          {deck.loading
            ? m(msg("Loading…"))
            : snoozed
              ? m(msg("No snoozed threads"))
              : m(msg("All caught up"))}
        </Text>
      )}
    </View>
  );
}

function Reply({
  card,
  reply,
  onReply,
  canOperate,
}: {
  card: AttentionCard;
  reply: string;
  onReply: (text: string) => void;
  canOperate: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  useAtomMount(environmentThreadDetails.threadAtom(card));
  const body = useAtomValue(
    useMemo(() => createAttentionTextAtom(card, environmentThreadDetails), [card]),
  );
  const [sending, setSending] = useState(false);
  const [error, setError] = useState(false);
  const [version, setVersion] = useState(0);
  const send = async () => {
    setSending(true);
    setError(false);
    const result = await sendMessage({
      environmentId: card.environmentId,
      threadId: card.threadId,
      text: reply.trim(),
      followUp: "queue",
    });
    if (result?._tag === "Success") {
      onReply("");
      setVersion((v) => v + 1);
    } else setError(true);
    setSending(false);
  };
  return (
    <>
      <Text fontSize={16} color={theme.foreground}>
        {body}
      </Text>
      <RequestField
        key={version}
        placeholder={m(msg("Reply"))}
        defaultValue={reply}
        editable={canOperate && !sending}
        onChange={onReply}
      />
      <Button
        label={m(msg("Send"))}
        disabled={!reply.trim() || sending || !canOperate}
        onPress={() => void send()}
      />
      {canOperate && (card.kind === "failure" || card.kind === "result") ? (
        <Button
          label={m(msg("Settle"))}
          disabled={sending || !!reply.trim()}
          onPress={() => void settleThread(card.thread)}
        />
      ) : null}
      {error ? (
        <Text fontSize={14} color={theme.danger}>
          {m(msg("Could not send message"))}
        </Text>
      ) : null}
    </>
  );
}
