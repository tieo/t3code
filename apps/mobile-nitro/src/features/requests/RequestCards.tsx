import { useAtomValue } from "@effect/atom-react";
import {
  type ClientInfoItem,
  type ClientTurnEnd,
  formatEta,
  type RequestsEntry,
  seenDwellMs,
} from "@t3tools/client-runtime/state/info-items";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { ZenOpenItem } from "@t3tools/client-runtime/state/zen-queue";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type InfoItemState,
  type ThreadId,
  isWebUrl,
} from "@t3tools/contracts";
import { themeColorWithAlpha } from "@t3tools/shared/mobileTheme";
import { Atom } from "effect/reactivity";
import { msg } from "gt-i18n";
import { type ReactNode, useState } from "react";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { type MessageResolver, useLocale, useMessages } from "../../i18n/messages.ts";
import { useSecondClock } from "../../lib/useSecondClock.ts";
import { selectSplitDetail, useSplitRole } from "../../navigation/splitView.ts";
import { openUrl } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { environmentThreadShells, projectAtomOrNone } from "../../state/threads.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { type Theme, useTheme } from "../../ui/theme.ts";
import { showAlert } from "../../ui/uikit.ts";
import { markSeen, pendingAnswersAtom } from "./requestsState.ts";
import { METER_WIDTH, useSeenDwell } from "./seenTracker.ts";

const TICK_ICON: Record<InfoItemState, string> = {
  stored: "checkmark",
  delivered: "checkmark.double",
  seen: "checkmark.double",
  done: "checkmark.circle",
};

function tickLabel(state: InfoItemState, m: MessageResolver): string {
  switch (state) {
    case "stored":
      return m(msg({ context: "info item state: on the server, not yet on a device" })`Stored`);
    case "delivered":
      return m(msg({ context: "info item state: a device has it" })`Delivered`);
    case "seen":
      return m(msg({ context: "info item state: on screen long enough to read" })`Seen`);
    case "done":
      return m(msg({ context: "info item state: the user acted on it" })`Done`);
  }
}

export const NO_THREAD_SHELL = Atom.make(null);

const isUnread = (item: ClientInfoItem) => item.state === "stored" || item.state === "delivered";

/** How far an item got: stored, delivered, seen (in the info colour) or done. Tap names it. */
export function InfoTick(props: { readonly item: ClientInfoItem }) {
  const theme = useTheme();
  const m = useMessages();
  const locale = useLocale();
  const { state } = props.item;
  const at = {
    seen: props.item.seenAt,
    done: props.item.doneAt,
    delivered: props.item.deliveredAt,
  }[state === "stored" ? "delivered" : state];
  return (
    <Pressable
      onPress={() =>
        void showAlert(
          tickLabel(state, m),
          at === undefined || state === "stored"
            ? ""
            : formatEta({ eta: at, etaKind: "known", now: Date.now(), locale }),
        )
      }
      layout={{ padding: 2 }}
    >
      <Icon
        name={TICK_ICON[state]}
        size={14}
        color={state === "seen" ? theme.primary : state === "done" ? theme.done : theme.iconMuted}
      />
    </Pressable>
  );
}

function useOpenThread() {
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const role = useSplitRole();
  return (params: DetailRoutes["Thread"]) =>
    selectSplitDetail<DetailRoutes, "Thread">(navigation, role, "Thread", params);
}

/** The thread that owes the answer: its title opens it, then what the row puts after it. */
function OwnerRow(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
  readonly children?: ReactNode;
}) {
  const theme = useTheme();
  const m = useMessages();
  const openThread = useOpenThread();
  const shell = useAtomValue(
    props.threadId === null
      ? NO_THREAD_SHELL
      : environmentThreadShells.threadShellAtom({
          environmentId: props.environmentId,
          threadId: props.threadId,
        }),
  );
  const project = useAtomValue(projectAtomOrNone(props.environmentId, shell?.projectId));
  const title = shell?.title || m(msg("Untitled thread"));
  const threadId = props.threadId;
  return (
    <View layout={{ flexDirection: "row", alignItems: "center", gap: 8, minHeight: 24 }}>
      {threadId === null ? (
        <View layout={{ flex: 1 }} />
      ) : (
        <Pressable
          onPress={() =>
            openThread({
              environmentId: props.environmentId,
              threadId,
              title,
              subtitle: project?.title ?? "",
            })
          }
          layout={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 4 }}
        >
          <Text fontSize={12} color={theme.secondary} numberOfLines={1} layout={{ flexShrink: 1 }}>
            {title}
          </Text>
          <Icon name="chevron.right" size={10} color={theme.iconMuted} />
        </Pressable>
      )}
      {props.children}
    </View>
  );
}

/** The time now, moving each minute: enough for a "today or not" clock time. */
export function useMinuteNow(): number {
  return useSecondClock(true, (ms) => Math.floor(ms / 60_000) * 60_000);
}

function Time(props: { readonly at: string }) {
  const theme = useTheme();
  const locale = useLocale();
  const now = useMinuteNow();
  return (
    <Text fontSize={12} color={theme.secondary}>
      {formatEta({ eta: props.at, etaKind: "known", now, locale })}
    </Text>
  );
}

function cardStyle(
  theme: Theme,
  look: "plain" | "landed" | "need" | "dim" | "inferred",
): { background?: string; borderColor: string; cornerRadius: number } {
  switch (look) {
    case "landed":
      return {
        background: theme.card,
        borderColor: themeColorWithAlpha(theme.done, 0.45),
        cornerRadius: 14,
      };
    case "inferred":
      // Nitro draws no dashed border: an inferred result keeps a neutral rim and its tag.
      return { background: theme.card, borderColor: theme.inputBorder, cornerRadius: 14 };
    case "need":
      return {
        background: theme.card,
        borderColor: themeColorWithAlpha(theme.warning, 0.45),
        cornerRadius: 14,
      };
    case "dim":
      return { borderColor: theme.borderSubtle, cornerRadius: 14 };
    case "plain":
      return { background: theme.card, borderColor: theme.border, cornerRadius: 14 };
  }
}

const CARD_LAYOUT = {
  borderWidth: 1,
  paddingLeft: 13,
  paddingRight: 13,
  paddingTop: 11,
  paddingBottom: 12,
  gap: 8,
} as const;

/** A result or failure line: its mark in the success or danger colour, then its words. */
function ResultNote(props: { readonly item: ClientInfoItem; readonly dim: boolean }) {
  const theme = useTheme();
  const failure = props.item.kind === "failure";
  return (
    <View layout={{ flexDirection: "row", gap: 8 }}>
      <Icon
        name={failure ? "exclamationmark.triangle" : "checkmark.circle"}
        size={15}
        color={props.dim ? theme.secondary : failure ? theme.danger : theme.done}
      />
      <Text
        fontSize={13}
        color={props.dim ? theme.secondary : theme.foreground}
        numberOfLines={0}
        layout={{ flex: 1 }}
      >
        {props.item.text}
      </Text>
    </View>
  );
}

function InferredTag() {
  const theme = useTheme();
  const m = useMessages();
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 4,
        paddingLeft: 6,
        paddingRight: 6,
        height: 20,
      }}
      style={{ background: theme.subtle, cornerRadius: 6 }}
    >
      <Icon name="doc.text.magnifyingglass" size={11} color={theme.secondary} />
      <Text fontSize={11} fontWeight="medium" color={theme.secondary}>
        {m(msg({ context: "tag on a result T3 read from a turn's last message" })`Inferred`)}
      </Text>
    </View>
  );
}

function NotAResult(props: { readonly item: ClientInfoItem }) {
  const m = useMessages();
  const canOperate = useEnvironmentScope(props.item.environmentId, AuthOrchestrationOperateScope);
  const [pending, setPending] = useState(false);
  return (
    <Button
      compact
      icon="hand.thumbsdown"
      label={m(msg("Not a result"))}
      disabled={!canOperate || pending}
      onPress={() => {
        setPending(true);
        void runAtomCommand(appAtomRegistry, serverEnvironment.markInfoItemNotAResult, {
          environmentId: props.item.environmentId,
          input: { itemId: props.item.itemId },
        }).then((result) => {
          if (result._tag === "Failure") {
            setPending(false);
            void showAlert(m(msg("Could not update the result")), "");
          }
        });
      }}
    />
  );
}

/** A decision's options (the first is the recommended one) or an action's page and Done. */
function NeedActions(props: { readonly item: ClientInfoItem }) {
  const m = useMessages();
  const { item } = props;
  const canOperate = useEnvironmentScope(item.environmentId, AuthOrchestrationOperateScope);
  const pendingAnswer = useAtomValue(pendingAnswersAtom, (pending) => pending.get(item.itemId));
  const [doneSent, setDoneSent] = useState(false);
  if (item.kind === "decide") {
    const answer = (option: string) => {
      const set = (next: (map: Map<typeof item.itemId, string>) => void) => {
        const map = new Map(appAtomRegistry.get(pendingAnswersAtom));
        next(map);
        appAtomRegistry.set(pendingAnswersAtom, map);
      };
      set((map) => map.set(item.itemId, option));
      void runAtomCommand(appAtomRegistry, serverEnvironment.answerInfoItem, {
        environmentId: item.environmentId,
        input: { itemId: item.itemId, option },
      }).then((result) => {
        if (result._tag === "Failure") {
          set((map) => map.delete(item.itemId));
          void showAlert(m(msg("Could not send the answer")), "");
        }
      });
    };
    return (
      <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        {(item.options ?? []).map((option, index) =>
          pendingAnswer === option ? (
            <View
              key={option}
              layout={{ height: 40, paddingLeft: 20, paddingRight: 20, justifyContent: "center" }}
            >
              <ActivityIndicator layout={{ width: 20, height: 20 }} />
            </View>
          ) : (
            <Button
              key={option}
              compact
              label={option}
              tone={index === 0 ? "primary" : "secondary"}
              disabled={!canOperate || pendingAnswer !== undefined}
              onPress={() => answer(option)}
            />
          ),
        )}
      </View>
    );
  }
  return (
    <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
      {item.url === undefined || !isWebUrl(item.url) ? null : (
        <Button
          compact
          tone="primary"
          icon="arrow.up.right"
          label={m(msg({ context: "button, opens the page where the user acts" })`Open`)}
          onPress={() => openUrl(item.url!)}
        />
      )}
      <Button
        compact
        icon="checkmark"
        label={m(msg({ context: "button, marks an action the user did as done" })`Done`)}
        disabled={!canOperate || doneSent}
        onPress={() => {
          setDoneSent(true);
          void runAtomCommand(appAtomRegistry, serverEnvironment.markInfoItemsDone, {
            environmentId: item.environmentId,
            input: { itemIds: [item.itemId] },
          }).then((result) => {
            if (result._tag === "Failure") {
              setDoneSent(false);
              void showAlert(m(msg("Could not mark it done")), "");
            }
          });
        }}
      />
    </View>
  );
}

function NeedBlock(props: { readonly item: ClientInfoItem }) {
  const theme = useTheme();
  return (
    <View layout={{ gap: 8 }}>
      <View layout={{ flexDirection: "row", gap: 8 }}>
        <Icon
          name={props.item.kind === "decide" ? "signpost.right" : "arrow.up.right.circle"}
          size={15}
          color={theme.warning}
        />
        <Text fontSize={13} color={theme.foreground} numberOfLines={0} layout={{ flex: 1 }}>
          {props.item.text}
        </Text>
      </View>
      <NeedActions key={props.item.itemId} item={props.item} />
    </View>
  );
}

/** B9: the owner's turn ended saying nothing, with the start of its last message quoted. */
function TurnEndedNote(props: { readonly end: ClientTurnEnd }) {
  const theme = useTheme();
  const m = useMessages();
  const [expanded, setExpanded] = useState(false);
  return (
    <Pressable
      onPress={() => setExpanded((value) => !value)}
      layout={{ flexDirection: "row", gap: 8 }}
    >
      <Icon name="circle.dashed" size={15} color={theme.secondary} />
      <View layout={{ flex: 1, gap: 2 }}>
        <Text fontSize={13} color={theme.secondary}>
          {m(msg("Turn ended without a result"))}
        </Text>
        <Text fontSize={13} color={theme.muted} numberOfLines={expanded ? 0 : 3}>
          {props.end.lastMessage}
        </Text>
      </View>
    </Pressable>
  );
}

function ProgressNote(props: { readonly text: string }) {
  const theme = useTheme();
  return (
    <View layout={{ flexDirection: "row", gap: 8 }}>
      <Icon name="arrow.turn.down.right" size={15} color={theme.iconMuted} />
      <Text fontSize={13} color={theme.secondary} numberOfLines={3} layout={{ flex: 1 }}>
        {props.text}
      </Text>
    </View>
  );
}

function useCardSeen(items: ReadonlyArray<ClientInfoItem>) {
  const unread = items.filter(isUnread);
  return useSeenDwell({
    active: unread.length > 0,
    dwellMs: seenDwellMs(unread.map((item) => item.text).join(" ")),
    onSeen: () => markSeen(unread),
  });
}

/** B1/B2/B4/B9/B10: the user's words, what landed on them, and the thread that owes them. */
export function RequestCard(props: {
  readonly entry: RequestsEntry<ZenOpenItem> & { readonly kind: "request" };
}) {
  const theme = useTheme();
  const { request, info, ownerThreadId } = props.entry;
  const { result, needs, turnEnded } = info;
  const shown = [...(result === null ? [] : [result]), ...needs];
  const { cardRef, fillRef } = useCardSeen(shown);
  const unread = shown.some(isUnread);
  const inferred = result?.source === "inferred";
  const dim = needs.length === 0 && result !== null && !isUnread(result);
  const look =
    needs.length > 0
      ? "need"
      : dim
        ? "dim"
        : inferred
          ? "inferred"
          : result !== null
            ? "landed"
            : "plain";
  const at = result?.createdAt ?? turnEnded?.endedAt ?? request.lastProgressAt ?? request.createdAt;
  return (
    <View ref={cardRef} layout={CARD_LAYOUT} style={cardStyle(theme, look)}>
      <Text fontSize={14} color={dim ? theme.secondary : theme.foreground} numberOfLines={2}>
        {request.text}
      </Text>
      {needs.map((need) => (
        <NeedBlock key={need.itemId} item={need} />
      ))}
      {result !== null ? (
        <ResultNote item={result} dim={dim} />
      ) : turnEnded !== null ? (
        <TurnEndedNote end={turnEnded} />
      ) : request.lastNote !== null ? (
        <ProgressNote text={request.lastNote} />
      ) : null}
      {inferred && result !== null && isUnread(result) ? (
        <View layout={{ flexDirection: "row" }}>
          <NotAResult key={result.itemId} item={result} />
        </View>
      ) : null}
      <OwnerRow environmentId={request.environmentId} threadId={ownerThreadId}>
        {inferred ? <InferredTag /> : null}
        {unread ? (
          <View
            layout={{ width: METER_WIDTH, height: 3, overflow: "hidden" }}
            style={{ background: theme.border, cornerRadius: 2 }}
          >
            <View
              ref={fillRef}
              layout={{ width: METER_WIDTH, height: 3 }}
              style={{ background: theme.secondary, cornerRadius: 2 }}
            />
          </View>
        ) : null}
        <Time at={at} />
        {result !== null ? <InfoTick item={result} /> : null}
      </OwnerRow>
    </View>
  );
}

/** A decision, action, result or failure about no open request. */
export function ItemCard(props: { readonly item: ClientInfoItem }) {
  const theme = useTheme();
  const { item } = props;
  const { cardRef, fillRef } = useCardSeen([item]);
  const need = item.kind === "decide" || item.kind === "act";
  const unread = isUnread(item);
  const inferred = item.source === "inferred";
  const look = need ? "need" : !unread ? "dim" : inferred ? "inferred" : "landed";
  return (
    <View ref={cardRef} layout={CARD_LAYOUT} style={cardStyle(theme, look)}>
      {need ? <NeedBlock item={item} /> : <ResultNote item={item} dim={!unread} />}
      {inferred && unread && !need ? (
        <View layout={{ flexDirection: "row" }}>
          <NotAResult key={item.itemId} item={item} />
        </View>
      ) : null}
      <OwnerRow environmentId={item.environmentId} threadId={item.threadId}>
        {inferred ? <InferredTag /> : null}
        {unread ? (
          <View
            layout={{ width: METER_WIDTH, height: 3, overflow: "hidden" }}
            style={{ background: theme.border, cornerRadius: 2 }}
          >
            <View
              ref={fillRef}
              layout={{ width: METER_WIDTH, height: 3 }}
              style={{ background: theme.secondary, cornerRadius: 2 }}
            />
          </View>
        ) : null}
        <Time at={item.createdAt} />
        <InfoTick item={item} />
      </OwnerRow>
    </View>
  );
}
