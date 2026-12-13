import { useAtomValue } from "@effect/atom-react";
import {
  type CardTopic,
  type ClientInfoItem,
  cardTopic,
} from "@t3tools/client-runtime/state/info-items";
import {
  type ZenRowItem,
  zenPinPage,
  zenPinStep,
  zenThreadPins,
} from "@t3tools/client-runtime/state/zen-overview";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, ScrollView, useWindowDimensions, View } from "react-native";
import { GestureDetector, usePanGesture } from "react-native-gesture-handler";
import { runOnJS } from "react-native-reanimated";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { serverEnvironment } from "../../state/server";
import { openZenOverview } from "./zen-overview-navigation";
import { useZenNow, useZenActionCount } from "./useZenOverview";
import { ZEN_TYPE_ICONS, useTypeLabel } from "./ZenOverviewRow";
import { useZenColors } from "./ZenStyle";
import { ZenRowControls } from "./ZenRowControls";

/** The card is one decision tall at most this much of the screen; a longer one scrolls inside. */
const MAX_CARD_HEIGHT_FRACTION = 0.4;
const SWIPE_DISTANCE = 48;
const SWIPE_VELOCITY = 600;

function Pager(props: {
  readonly index: number;
  readonly total: number;
  readonly onStep: (delta: -1 | 1) => void;
}) {
  const gt = useGT();
  const step = (delta: -1 | 1, label: string, icon: "chevron.left" | "chevron.right") => {
    const disabled = props.index + delta < 0 || props.index + delta >= props.total;
    return (
      <Pressable
        accessibilityLabel={label}
        accessibilityRole="button"
        accessibilityState={{ disabled }}
        disabled={disabled}
        hitSlop={8}
        onPress={() => props.onStep(delta)}
        className={disabled ? "p-1 opacity-30" : "p-1 active:opacity-60"}
      >
        <SymbolView name={icon} size={14} tintColorClassName="accent-icon-muted" />
      </Pressable>
    );
  };
  return (
    <View className="flex-row items-center">
      {step(-1, gt({ context: "shows the previous pinned card" })`Previous`, "chevron.left")}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`${{ position: props.index + 1 }} of ${{ total: props.total }}`}
        accessibilityHint={gt`Opens the Zen overview`}
        hitSlop={8}
        onPress={openZenOverview}
        className="active:opacity-60"
      >
        <Text textRole="label" className="min-w-9 text-center text-foreground-muted">
          {`${props.index + 1}/${props.total}`}
        </Text>
      </Pressable>
      {step(1, gt({ context: "shows the next pinned card" })`Next`, "chevron.right")}
    </View>
  );
}

function PinCard(props: {
  readonly item: ZenRowItem;
  readonly thread: ScopedThreadRef;
  readonly topic: CardTopic;
  readonly page: { readonly index: number; readonly total: number };
  readonly maxHeight: number;
  readonly onStep: (delta: -1 | 1) => void;
}) {
  const gt = useGT();
  const typeLabel = useTypeLabel();
  const { item, topic } = props;
  const tint = "accent-warning-foreground";
  const { onStep } = props;
  const swipe = usePanGesture({
    activeOffsetX: [-16, 16],
    failOffsetY: [-12, 12],
    onDeactivate: (event) => {
      if (event.canceled) return;
      const far = Math.abs(event.translationX) > SWIPE_DISTANCE;
      const fast = Math.abs(event.velocityX) > SWIPE_VELOCITY;
      if (!far && !fast) return;
      // A swipe left brings the next card in from the right.
      runOnJS(onStep)(event.translationX < 0 ? 1 : -1);
    },
  });
  return (
    <GestureDetector gesture={swipe}>
      <View
        className="gap-2 rounded-[20px] border-continuous bg-card p-4"
        style={{ maxHeight: props.maxHeight }}
      >
        <View className="flex-row items-center gap-1.5">
          <SymbolView name={ZEN_TYPE_ICONS[item.type]} size={13} tintColorClassName={tint} />
          <Text textRole="label" className="flex-1 text-foreground-secondary">
            {typeLabel(item.type)}
          </Text>
          {props.page.total > 1 ? (
            <Pager index={props.page.index} total={props.page.total} onStep={props.onStep} />
          ) : null}
        </View>
        <Text textRole="footnote" className="font-semibold text-foreground">
          {topic.kind === "openItem"
            ? topic.text
            : topic.kind === "thread"
              ? topic.title
              : gt({ context: "a card whose session or request is not known" })`Unknown topic`}
        </Text>
        <ScrollView className="shrink" showsVerticalScrollIndicator={false}>
          <View className="gap-1">
            <Text selectable textRole="footnote" className="text-foreground">
              {item.text}
            </Text>
            <ZenRowControls key={item.key} item={item} thread={props.thread} />
          </View>
        </ScrollView>
      </View>
    </GestureDetector>
  );
}

/** Pending actions and decisions above the composer. */
function ThreadPins(props: {
  readonly thread: ScopedThreadRef;
  /** The session's title, null while it is not known. */
  readonly threadTitle: string | null;
}) {
  const { thread } = props;
  const live = useAtomValue(
    serverEnvironment.infoItemsLive({ environmentId: thread.environmentId, input: {} }),
  );
  const openItemsLive = useAtomValue(
    serverEnvironment.openItemsLive({ environmentId: thread.environmentId, input: {} }),
  );
  const now = useZenNow();
  const { height } = useWindowDimensions();
  const [selected, setSelected] = useState<{ readonly key: string | null; readonly index: number }>(
    { key: null, index: 0 },
  );
  const items: ReadonlyArray<ClientInfoItem> = AsyncResult.isSuccess(live)
    ? live.value.items.map((item) => ({ ...item, environmentId: thread.environmentId }))
    : [];
  const pins = zenThreadPins({ items, thread, now: new Date(now).toISOString() });
  const page = zenPinPage(pins, selected);
  const shown = page === null ? null : page.item;
  if (page === null || shown === null) return null;
  const step = (delta: -1 | 1) => {
    const next = zenPinStep(pins, page, delta);
    if (next !== null) setSelected({ key: next.key, index: page.index + delta });
  };
  const info = shown.infoItem;
  return (
    <View className="px-4 pb-3">
      <PinCard
        item={shown}
        thread={thread}
        topic={cardTopic({
          about: info?.about,
          openItems: AsyncResult.isSuccess(openItemsLive) ? openItemsLive.value.items : [],
          threadTitle: props.threadTitle,
        })}
        page={page}
        maxHeight={Math.round(height * MAX_CARD_HEIGHT_FRACTION)}
        onStep={step}
      />
    </View>
  );
}

export function ThreadZenPins(props: { thread: ScopedThreadRef; threadTitle: string | null }) {
  const gt = useGT();
  const colors = useZenColors();
  const count = useZenActionCount();
  return (
    <>
      <ThreadPins {...props} />
      <Pressable
        accessibilityRole="button"
        onPress={openZenOverview}
        accessibilityHint={gt`Opens the Zen overview`}
        className="min-h-11 flex-row items-center gap-2 px-4 active:opacity-60"
      >
        <SymbolView name="water.waves" size={20} tintColor={colors.zen} />
        <Text textRole="body" className="font-t3-medium">{gt({
          context: "page title, the overview of every session",
        })`Zen`}</Text>
        <View className="flex-1" />
        {count > 0 ? (
          <Text
            textRole="footnote"
            className="shrink font-t3-medium"
            style={{ color: colors.gold }}
          >
            {gt({ context: "Zen overview section, sessions waiting on the user" })`Needs you`}{" "}
            {count}
          </Text>
        ) : null}
        <SymbolView name="chevron.right" size={17} tintColor={colors.muted} />
      </Pressable>
    </>
  );
}
