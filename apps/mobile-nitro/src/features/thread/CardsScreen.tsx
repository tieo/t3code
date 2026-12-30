import { cardsDeckAtom } from "../../state/attention-deck.ts";
import { Composer } from "./Composer.tsx";
import { MessageMarkdown } from "./MessageMarkdown.tsx";
import { GuestMessageContent } from "./Timeline.tsx";
import { useAtomMount, useAtomValue } from "@effect/atom-react";
import {
  attentionCardLabel,
  attentionCardPreview,
  cardKinds,
  attentionPage,
  createAttentionBodyAtom,
  type AttentionCard,
} from "@t3tools/client-runtime/state/attention-deck";
import { canSnooze } from "@t3tools/client-runtime/state/thread-settled";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { INDEFINITE_SNOOZE_UNTIL } from "@t3tools/contracts/settings";
import { msg } from "gt-i18n";
import { useMemo, useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { ScrollView, ScrollViewContent, Text, View } from "nitro-ui-renderer";
import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { environmentThreadDetails, projectAtomOrNone } from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { KeyboardInset } from "../../ui/KeyboardInset.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { ProjectFavicon, ThreadGroupGlyph } from "../../ui/ProjectFavicon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useBottomInset } from "../../ui/bottomInsets.ts";
import { useSafeArea } from "../../ui/safeArea.ts";
import { useTheme } from "../../ui/theme.ts";
import { settleThread, snoozeThread, unsnoozeThread } from "../home/threadListActions.ts";
import { PendingApprovalCard, PendingUserInputCard } from "./RequestCards.tsx";

export function CardsScreen() {
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const params = useRoute().params as DetailRoutes["Cards"];
  const scope = params?.scope;
  const filter = params?.filter;
  const m = useMessages();
  const theme = useTheme();
  const insets = useSafeArea("top", "left", "right");
  const bottom = useBottomInset();
  const deck = useAtomValue(useMemo(() => cardsDeckAtom(scope, filter), [scope, filter]));
  const [now] = useState(() => new Date().toISOString());
  const [snoozed, setSnoozed] = useState(false);
  const [key, setKey] = useState<string | null>(null);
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
        {snoozedCount > 0 || snoozed ? (
          <Button
            compact
            tone="text"
            label={snoozed ? m(msg("Cards")) : m(msg`Snoozed ${{ count: snoozedCount }}`)}
            onPress={() => {
              setKey(null);
              setSnoozed(!snoozed);
            }}
          />
        ) : (
          <View />
        )}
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
        <ScrollView contentInsetAdjustmentBehavior="never" layout={{ height: 260 }}>
          <ScrollViewContent layout={{ gap: 4 }}>
            {items.map((entry) => {
              const kind = cardKinds[entry.kind];
              const label = attentionCardLabel(entry);
              const tint =
                entry.kind === "result"
                  ? theme.online
                  : entry.kind === "input" || entry.kind === "approval"
                    ? theme.warningForeground
                    : entry.kind === "failure"
                      ? theme.danger
                      : theme.input;
              return (
                <Pressable
                  key={entry.key}
                  accessibilityTitle={[m(kind.label), attentionCardPreview(entry), entry.title]
                    .filter(Boolean)
                    .join(" · ")}
                  layout={{ gap: 6, padding: 11, borderWidth: 1 }}
                  style={{
                    background: entry === card ? theme.cardAlt : theme.screen,
                    cornerRadius: 8,
                    borderColor: entry === card ? theme.primaryText : theme.screen,
                  }}
                  onPress={() => {
                    setKey(entry.key);
                    setExpanded(false);
                  }}
                >
                  <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                    <Icon name={kind.symbol} size={16} color={tint} />
                    <Text fontSize={12} fontWeight="medium" color={tint}>
                      {m(kind.label)}
                    </Text>
                  </View>
                  <Text
                    fontSize={14}
                    fontWeight="medium"
                    numberOfLines={4}
                    color={theme.foreground}
                  >
                    {label}
                  </Text>
                  {label !== entry.title && (
                    <View layout={{ flexDirection: "row", gap: 6 }}>
                      <Icon name="bubble.left.and.bubble.right" size={14} color={theme.secondary} />
                      <Text
                        layout={{ flex: 1 }}
                        fontSize={12}
                        numberOfLines={2}
                        color={theme.secondary}
                      >
                        {entry.title}
                      </Text>
                    </View>
                  )}
                </Pressable>
              );
            })}
          </ScrollViewContent>
        </ScrollView>
      ) : null}
      {card ? (
        <>
          <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <Pressable
              layout={{ flex: 1 }}
              onPress={() =>
                navigation.push("Thread", {
                  environmentId: card.environmentId,
                  threadId: card.threadId,
                  title: card.title,
                  subtitle: "",
                })
              }
            >
              <CardThreadTitle card={card} />
            </Pressable>
            {canOperate ? (
              <View layout={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                {card.snoozed ? (
                  <Pressable
                    layout={{ padding: 10 }}
                    accessibilityTitle={m(msg("Unsnooze"))}
                    onPress={() => void unsnoozeThread(card.thread)}
                  >
                    <Icon name="clock" size={18} color={theme.icon} />
                  </Pressable>
                ) : canSnooze(card.thread, { now }) ? (
                  <Pressable
                    layout={{ padding: 10 }}
                    accessibilityTitle={m(msg("Snooze thread"))}
                    onPress={() => void snoozeThread(card.thread, INDEFINITE_SNOOZE_UNTIL)}
                  >
                    <Icon name="clock" size={18} color={theme.icon} />
                  </Pressable>
                ) : null}
                {card.kind === "failure" || card.kind === "result" ? (
                  <Pressable
                    layout={{ padding: 10 }}
                    accessibilityTitle={m(msg("Settle"))}
                    onPress={() => void settleThread(card.thread)}
                  >
                    <Icon name="checkmark" size={18} color={theme.icon} />
                  </Pressable>
                ) : null}
              </View>
            ) : null}
          </View>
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
              <>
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
                      <ResultMarkdown card={card} />
                    )}
                  </ScrollViewContent>
                </ScrollView>
                {!card.guest && !(card.kind === "approval" && approval) ? (
                  <Composer threadRef={card} bottomInset={0} />
                ) : null}
              </>
            )}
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

function ResultMarkdown({ card }: { card: AttentionCard }) {
  useAtomMount(environmentThreadDetails.threadAtom(card));
  const m = useMessages();
  const theme = useTheme();
  const body = useAtomValue(
    useMemo(() => createAttentionBodyAtom(card, environmentThreadDetails), [card]),
  );
  if (body.status === "loading") {
    return (
      <Text fontSize={14} color={theme.secondary}>
        {m(msg("Loading…"))}
      </Text>
    );
  }
  if (body.status === "missing") {
    return (
      <Text fontSize={14} color={theme.secondary}>
        {m(msg("Message unavailable here. Open the thread to inspect it."))}
      </Text>
    );
  }
  return <MessageMarkdown threadRef={card} text={body.text} />;
}

function CardThreadTitle({ card }: { card: AttentionCard }) {
  const theme = useTheme();
  const project = useAtomValue(projectAtomOrNone(card.environmentId, card.thread.projectId));
  const groupIcon = card.thread.group?.icon;
  return (
    <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
      {groupIcon && groupIcon.kind !== "lucide" ? (
        <ThreadGroupGlyph icon={groupIcon} size={16} />
      ) : project ? (
        <ProjectFavicon
          environmentId={project.environmentId}
          projectTitle={project.title}
          workspaceRoot={project.workspaceRoot}
          faviconPath={project.faviconPath ?? null}
          projectIcon={project.projectIcon ?? null}
          size={16}
        />
      ) : null}
      <View layout={{ flex: 1, minWidth: 0 }}>
        <Text fontSize={14} color={theme.primaryText} numberOfLines={1}>
          {card.title}
        </Text>
        {project ? (
          <Text fontSize={12} color={theme.secondary} numberOfLines={1}>
            {project.title}
          </Text>
        ) : null}
      </View>
    </View>
  );
}
