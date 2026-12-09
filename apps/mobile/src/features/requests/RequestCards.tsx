import { isWebUrl } from "@t3tools/contracts";
import {
  seenDwellMs,
  type ClientInfoItem,
  type RequestsEntry,
} from "@t3tools/client-runtime/state/info-items";
import type { ZenOpenItem } from "@t3tools/client-runtime/state/zen-queue";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, InfoItemState, ThreadId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useEffect, useEffectEvent, useState, type ReactNode } from "react";
import { Pressable, View } from "react-native";
import Animated, {
  cancelAnimation,
  Easing,
  type SharedValue,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";

import { RelativeTime } from "../../components/RelativeTime";
import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { cn } from "../../lib/cn";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

export type RequestEntry = RequestsEntry<ZenOpenItem>;

/** Items on a card the user has not read yet; reading the card marks them seen. */
export function unseenItemsOf(entry: RequestEntry): ReadonlyArray<ClientInfoItem> {
  const items =
    entry.kind === "request"
      ? [...(entry.info.result === null ? [] : [entry.info.result]), ...entry.info.needs]
      : [entry.item];
  return items.filter((item) => item.state === "stored" || item.state === "delivered");
}

function reportFailure(title: string, result: AtomCommandResult<unknown, unknown>) {
  if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return false;
  Dialog.alert(title, String(squashAtomCommandFailure(result)));
  return true;
}

const TICK_ICONS: Record<InfoItemState, AppSymbolName> = {
  stored: "checkmark",
  delivered: "checkmark.double",
  seen: "checkmark.double",
  done: "checkmark.circle.fill",
};

/** How far an item got: stored on the server, on a device, read, acted on. */
export function InfoTick(props: { readonly state: InfoItemState }) {
  const gt = useGT();
  const label = {
    stored: gt({ context: "info item state" })`Stored`,
    delivered: gt({ context: "info item state" })`Delivered`,
    seen: gt({ context: "info item state" })`Seen`,
    done: gt({ context: "info item state" })`Done`,
  }[props.state];
  return (
    <View accessible accessibilityLabel={label}>
      <SymbolView
        name={TICK_ICONS[props.state]}
        size={15}
        tintColorClassName={props.state === "seen" ? "accent-primary-text" : "accent-icon-muted"}
      />
    </View>
  );
}

/**
 * While a card is on screen it fills once over its dwell time, then the card counts as read.
 * The timer and the fill are one-shot: leaving the screen or the app starts both over.
 */
function useSeenDwell(input: {
  readonly items: ReadonlyArray<ClientInfoItem>;
  readonly dwelling: boolean;
  readonly onSeen: (items: ReadonlyArray<ClientInfoItem>) => void;
}) {
  const fill = useSharedValue(0);
  const { items, dwelling, onSeen } = input;
  const active = dwelling && items.length > 0;
  const ms = seenDwellMs(items.map((item) => item.text).join(" "));
  const ids = items.map((item) => item.itemId).join("\n");
  // The timer reads the items when it fires; ones that changed meanwhile start a new timer.
  const markRead = useEffectEvent((expected: string) => {
    if (expected === ids) onSeen(items);
  });
  const start = useEffectEvent(() => {
    fill.set(0);
    fill.set(withTiming(1, { duration: ms, easing: Easing.linear }));
  });
  const stop = useEffectEvent((reset: boolean) => {
    cancelAnimation(fill);
    if (reset) fill.set(0);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- runs the dwell timer and its one-shot meter while the card is on screen; the same items keep the timer
  useEffect(() => {
    if (!active) {
      stop(true);
      return;
    }
    start();
    const timer = setTimeout(() => markRead(ids), ms);
    return () => {
      clearTimeout(timer);
      stop(false);
    };
  }, [active, ids, ms]);
  return { fill, active };
}

function SeenMeter(props: { readonly fill: SharedValue<number> }) {
  const { fill } = props;
  const style = useAnimatedStyle(() => ({ width: `${fill.get() * 100}%` }));
  return (
    <View className="h-1 w-12 overflow-hidden rounded-full bg-subtle">
      <Animated.View className="h-full rounded-full bg-primary" style={style} />
    </View>
  );
}

function OwnerRow(props: {
  readonly title: string | null;
  readonly onOpenThread: (() => void) | null;
  readonly meter: SharedValue<number> | null;
  readonly at: string;
  readonly trailing?: ReactNode;
}) {
  const gt = useGT();
  const title = props.title ?? gt`Unknown thread`;
  return (
    <View className="flex-row items-center gap-2 pt-1">
      {props.onOpenThread === null ? (
        <Text textRole="footnote" numberOfLines={1} className="shrink text-foreground-muted">
          {title}
        </Text>
      ) : (
        <Pressable
          accessibilityRole="link"
          accessibilityHint={gt`Opens the thread`}
          onPress={props.onOpenThread}
          hitSlop={6}
          className="shrink active:opacity-60"
        >
          <Text textRole="footnote" numberOfLines={1} className="text-foreground-secondary">
            {title}
          </Text>
        </Pressable>
      )}
      <View className="flex-1" />
      {props.meter === null ? null : <SeenMeter fill={props.meter} />}
      {props.trailing}
      <Text textRole="caption" className="text-foreground-muted">
        <RelativeTime timestamp={props.at} />
      </Text>
    </View>
  );
}

function InferredTag() {
  const gt = useGT();
  return (
    <View className="flex-row items-center gap-1 rounded-md bg-subtle px-1.5 py-0.5">
      <SymbolView
        name="doc.text.magnifyingglass"
        size={12}
        tintColorClassName="accent-icon-muted"
      />
      <Text textRole="caption" className="text-foreground-muted">
        {gt({
          context: "info item read from a turn's last message, not told by the agent",
        })`Inferred`}
      </Text>
    </View>
  );
}

function ResultNote(props: { readonly item: ClientInfoItem }) {
  const gt = useGT();
  const failed = props.item.kind === "failure";
  const notAResult = useAtomCommand(serverEnvironment.markInfoItemNotAResult, {
    label: "info item not a result",
    reportFailure: false,
  });
  const [busy, setBusy] = useState(false);
  const markNotAResult = async () => {
    setBusy(true);
    const result = await notAResult({
      environmentId: props.item.environmentId,
      input: { itemId: props.item.itemId },
    });
    setBusy(false);
    reportFailure(gt`Could not mark it`, result);
  };
  return (
    <View className="gap-2">
      <View className="flex-row gap-2">
        <SymbolView
          name={failed ? "exclamationmark.triangle" : "checkmark.circle"}
          size={16}
          tintColorClassName={failed ? "accent-danger-foreground" : "accent-adaptive-emerald-600"}
        />
        <Text textRole="body" className="flex-1 text-foreground">
          {props.item.text}
        </Text>
      </View>
      {props.item.source === "inferred" ? (
        <View className="flex-row">
          <Button
            tone="secondary"
            size="compact"
            icon="hand.thumbsdown"
            label={gt`Not a result`}
            loading={busy}
            onPress={() => void markNotAResult()}
          />
        </View>
      ) : null}
    </View>
  );
}

/** A decision with its options, or an action with its page and Done. They stay until done. */
function NeedsBlock(props: { readonly item: ClientInfoItem; readonly showText: boolean }) {
  const gt = useGT();
  const { item } = props;
  const [pending, setPending] = useState<string | null>(null);
  const answer = useAtomCommand(serverEnvironment.answerInfoItem, {
    label: "info item answer",
    reportFailure: false,
  });
  const done = useAtomCommand(serverEnvironment.markInfoItemsDone, {
    label: "info item done",
    reportFailure: false,
  });
  const choose = async (option: string) => {
    if (pending !== null) return;
    setPending(option);
    const result = await answer({
      environmentId: item.environmentId,
      input: { itemId: item.itemId, option },
    });
    // On success the item leaves with the server's next list; the button stays busy until then.
    if (reportFailure(gt`Could not send the answer`, result)) setPending(null);
  };
  const markDone = async () => {
    if (pending !== null) return;
    setPending("done");
    const result = await done({
      environmentId: item.environmentId,
      input: { itemIds: [item.itemId] },
    });
    if (reportFailure(gt`Could not mark it done`, result)) setPending(null);
  };
  return (
    <View className="gap-2">
      {props.showText ? (
        <View className="flex-row gap-2">
          <SymbolView
            name="signpost.right"
            size={16}
            tintColorClassName="accent-warning-foreground"
          />
          <Text textRole="body" className="flex-1 text-foreground">
            {item.text}
          </Text>
        </View>
      ) : null}
      {item.kind === "decide" ? (
        <View className="flex-row flex-wrap gap-2">
          {(item.options ?? []).map((option, index) => (
            <Button
              key={option}
              size="compact"
              tone={index === 0 ? "primary" : "secondary"}
              label={option}
              loading={pending === option}
              disabled={pending !== null && pending !== option}
              onPress={() => void choose(option)}
            />
          ))}
        </View>
      ) : (
        <View className="flex-row flex-wrap gap-2">
          {item.url === undefined || !isWebUrl(item.url) ? null : (
            <Button
              size="compact"
              tone="primary"
              icon="arrow.up.right"
              label={gt({ context: "verb, opens the page where the user acts" })`Open`}
              onPress={() => void tryOpenExternalUrl(item.url!)}
            />
          )}
          <Button
            size="compact"
            tone="secondary"
            icon="checkmark"
            label={gt({ context: "verb, marks an action as done" })`Done`}
            loading={pending === "done"}
            onPress={() => void markDone()}
          />
        </View>
      )}
    </View>
  );
}

function TurnEnded(props: { readonly lastMessage: string }) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  return (
    <View className="flex-row gap-2">
      <SymbolView name="circle.dashed" size={16} tintColorClassName="accent-icon-muted" />
      <View className="flex-1 gap-1">
        <Text textRole="footnote" className="text-foreground-muted">
          {gt`Turn ended without a result`}
        </Text>
        {props.lastMessage === "" ? null : (
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded }}
            accessibilityHint={expanded ? gt`Shows less` : gt`Shows the whole message`}
            onPress={() => setExpanded((value) => !value)}
            className="border-l-2 border-border pl-2 active:opacity-60"
          >
            <Text
              textRole="footnote"
              numberOfLines={expanded ? undefined : 3}
              className="text-foreground-secondary"
            >
              {props.lastMessage}
            </Text>
          </Pressable>
        )}
      </View>
    </View>
  );
}

export interface RequestCardProps {
  readonly entry: RequestEntry;
  readonly threadTitle: (environmentId: EnvironmentId, threadId: ThreadId) => string | null;
  readonly onOpenThread: (environmentId: EnvironmentId, threadId: ThreadId) => void;
  /** On screen, in an active app: the card is being read. */
  readonly dwelling: boolean;
  readonly onSeen: (items: ReadonlyArray<ClientInfoItem>) => void;
}

/** A request with what landed on it, or an item about no open request. */
export function RequestCard(props: RequestCardProps) {
  const { entry } = props;
  const unseen = unseenItemsOf(entry);
  const { fill, active } = useSeenDwell({
    items: unseen,
    dwelling: props.dwelling,
    onSeen: props.onSeen,
  });
  if (entry.kind === "item") {
    const { item } = entry;
    const needs = item.kind === "decide" || item.kind === "act";
    return (
      <View
        className={cn(
          "gap-2 rounded-2xl border p-4",
          needs ? "border-warning-border bg-warning" : "border-border bg-card",
          item.source === "inferred" && "border-dashed",
          !needs && unseen.length === 0 && "opacity-60",
        )}
      >
        {needs ? <NeedsBlock item={item} showText /> : <ResultNote item={item} />}
        <OwnerRow
          title={
            item.threadId === null ? null : props.threadTitle(item.environmentId, item.threadId)
          }
          onOpenThread={
            item.threadId === null
              ? null
              : () => props.onOpenThread(item.environmentId, item.threadId!)
          }
          meter={active ? fill : null}
          at={item.createdAt}
          trailing={
            <>
              {item.source === "inferred" ? <InferredTag /> : null}
              {needs ? null : <InfoTick state={item.state} />}
            </>
          }
        />
      </View>
    );
  }
  const { request, info } = entry;
  const needs = info.needs.length > 0;
  const result = info.result;
  const read = !needs && result !== null && unseen.length === 0;
  return (
    <View
      className={cn(
        "gap-2 rounded-2xl border p-4",
        needs ? "border-warning-border bg-warning" : "border-border bg-card",
        result?.source === "inferred" && "border-dashed",
        read && "opacity-60",
      )}
    >
      <Text textRole="body" className="font-t3-medium text-foreground">
        {request.text}
      </Text>
      {result !== null ? (
        <ResultNote item={result} />
      ) : info.turnEnded !== null ? (
        <TurnEnded lastMessage={info.turnEnded.lastMessage} />
      ) : request.lastNote !== null ? (
        <Text textRole="footnote" className="text-foreground-secondary">
          {request.lastNote}
        </Text>
      ) : null}
      {info.needs.map((item) => (
        <NeedsBlock key={item.itemId} item={item} showText />
      ))}
      <OwnerRow
        title={props.threadTitle(request.environmentId, entry.ownerThreadId)}
        onOpenThread={() => props.onOpenThread(request.environmentId, entry.ownerThreadId)}
        meter={active ? fill : null}
        at={
          result?.createdAt ??
          info.turnEnded?.endedAt ??
          request.lastProgressAt ??
          request.createdAt
        }
        trailing={
          <>
            {result?.source === "inferred" ? <InferredTag /> : null}
            {result === null ? null : <InfoTick state={result.state} />}
          </>
        }
      />
    </View>
  );
}
