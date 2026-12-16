import { Image } from "expo-image";
import { assetImageSource } from "../../lib/assetImageSource";
import { useAssetUrlState } from "../../state/assets";
import { readAloudController } from "../read-aloud/playback";
import { alertReadAloudError } from "../read-aloud/ReadAloudButton";
import { useState, useSyncExternalStore } from "react";
import { Button } from "../../components/ui/Button";
import { isWebUrl } from "@t3tools/contracts";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import {
  zenSourceContent,
  zenContext,
  zenTranscript,
} from "@t3tools/client-runtime/state/zen-overview";
import { formatEta, type ClientInfoItem } from "@t3tools/client-runtime/state/info-items";
import type {
  ZenItemType,
  ZenOverviewRow as Row,
  ZenRowItem,
  ZenTick,
} from "@t3tools/client-runtime/state/zen-overview";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { useGT } from "gt-react-native";
import type { ReactNode } from "react";
import { Pressable, View } from "react-native";
import Animated, { useAnimatedStyle, type SharedValue } from "react-native-reanimated";

import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { cn } from "../../lib/cn";
import { useSeenDwell } from "./zenSeen";
import { useZenColors } from "./ZenStyle";
import { ZenRowControls, useZenDelivery } from "./ZenRowControls";

export const ZEN_TYPE_ICONS: Record<ZenItemType, AppSymbolName> = {
  question: "questionmark.bubble",
  approval: "exclamationmark.shield",
  secret: "key",
  decide: "arrow.triangle.split",
  act: "hand.tap",
  result: "text.bubble.fill",
  failure: "exclamationmark.circle",
  owed: "quote.opening",
  status: "clock",
};

/** Words for an age: minutes, then hours, then days. */
export function useCompactAge() {
  const gt = useGT();
  return (minutes: number) => {
    const count = Math.max(0, Math.floor(minutes));
    if (count < 60) return gt`${{ count }}m`;
    if (count < 48 * 60) return gt`${{ count: Math.floor(count / 60) }}h`;
    return gt`${{ count: Math.floor(count / (24 * 60)) }}d`;
  };
}

export function useTypeLabel() {
  const gt = useGT();
  return (type: ZenItemType): string =>
    ({
      question: gt({ context: "item type, the agent asks the user" })`Question`,
      approval: gt({ context: "item type, the agent asks for permission" })`Approval`,
      secret: gt({ context: "item type, a sign-in waits on the user" })`Sign-in`,
      decide: gt({ context: "item type, the user picks an option" })`Decide`,
      act: gt({ context: "item type, the user does something outside T3" })`Act`,
      result: gt({ context: "item type, work the agent finished" })`Result`,
      failure: gt({ context: "item type, work the agent could not finish" })`Failed`,
      owed: gt({ context: "item type, the agent owes the user an answer" })`Owed`,
      status: gt({ context: "item type, what the agent does now" })`Status`,
    })[type];
}

/** How far an item got: stored, on a device, read, answered or acted on. */
export function Tick(props: { readonly tick: ZenTick }) {
  const gt = useGT();
  const label = {
    stored: gt({ context: "info item state" })`Stored`,
    delivered: gt({ context: "info item state" })`Delivered`,
    seen: gt({ context: "info item state" })`Seen`,
    answered: gt({ context: "info item state" })`Answered`,
    done: gt({ context: "info item state" })`Done`,
  }[props.tick];
  return (
    <View accessible accessibilityLabel={label}>
      <SymbolView
        name={props.tick === "stored" ? "checkmark" : "checkmark.double"}
        size={15}
        tintColorClassName={
          props.tick === "seen" || props.tick === "answered"
            ? "accent-primary-text"
            : "accent-icon-muted"
        }
      />
    </View>
  );
}

function Cell(props: {
  readonly icon?: AppSymbolName;
  readonly tone?: "muted" | "warning" | "success" | "danger" | "info" | "known";
  readonly children?: ReactNode;
}) {
  const tone = props.tone ?? "muted";
  const text = {
    muted: "text-foreground-muted",
    warning: "text-warning-foreground",
    success: "text-adaptive-emerald-600-400",
    danger: "text-danger-foreground",
    info: "text-adaptive-sky-600-400",
    known: "text-foreground-secondary",
  }[tone];
  const icon = {
    muted: "accent-icon-muted",
    warning: "accent-warning-foreground",
    success: "accent-adaptive-emerald-600-400",
    danger: "accent-danger-foreground",
    info: "accent-adaptive-sky-600-400",
    known: "accent-foreground-secondary",
  }[tone];
  return (
    <View className="shrink-0 flex-row items-center gap-1">
      {props.icon === undefined ? null : (
        <SymbolView name={props.icon} size={13} tintColorClassName={icon} />
      )}
      {typeof props.children === "string" ? (
        <Text textRole="label" className={cn("tabular-nums", text)}>
          {props.children}
        </Text>
      ) : (
        props.children
      )}
    </View>
  );
}

/** When an item with an eta ends: a clock, "~" for an estimate, "+80m" once it is late. */
export function EtaCell(props: { readonly item: ZenRowItem; readonly now: number }) {
  const locale = useFormattingLocale();
  const age = useCompactAge();
  const { item } = props;
  const late = item.overdueMinutes;
  const eta = formatEta({
    eta: item.eta!,
    etaKind: item.etaKind ?? "estimate",
    now: props.now,
    locale,
  });
  const tone = late !== undefined ? "warning" : item.etaKind === "known" ? "known" : "muted";
  return (
    <Cell
      icon={
        late !== undefined
          ? "clock.badge.exclamationmark"
          : item.type === "owed"
            ? "checklist"
            : "clock"
      }
      tone={tone}
    >
      <View className="flex-row items-center gap-1">
        <Text
          textRole="label"
          className={cn(
            "tabular-nums",
            tone === "warning"
              ? "text-warning-foreground"
              : tone === "known"
                ? "text-foreground-secondary"
                : "text-foreground-muted",
          )}
        >
          {eta}
        </Text>
        {late === undefined ? null : (
          <Text textRole="label" className="font-t3-bold tabular-nums text-warning-foreground">
            {`+${age(late)}`}
          </Text>
        )}
      </View>
    </Cell>
  );
}

/** The one state a row knows, strongest first. */
function StateCell(props: {
  readonly row: Row;
  readonly now: number;
  readonly onOpenEta: () => void;
}) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const age = useCompactAge();
  const typeLabel = useTypeLabel();
  const { row } = props;
  const top = row.top;
  const minutesSince = (at: string | null) =>
    at === null ? null : (props.now - Date.parse(at)) / 60_000;
  const time = (at: string) => formatEta({ eta: at, etaKind: "known", now: props.now, locale });
  if (top === null || (top.type === "status" && top.eta === undefined)) {
    const { activity } = row;
    const since = minutesSince(activity.since);
    if (activity.kind === "working") {
      return (
        <Cell icon="circle.dashed" tone="info">
          {since === null ? gt`Working` : gt`Working ${{ age: age(since) }}`}
        </Cell>
      );
    }
    if (activity.kind === "waiting") {
      return (
        <Cell icon="circle.dashed.inset.filled">{gt`Waiting ${{ age: age(since ?? 0) }}`}</Cell>
      );
    }
    return activity.since === null ? null : <Cell>{time(activity.since)}</Cell>;
  }
  if (top.open && top.type === "act") return null;
  if (top.open || top.type === "result" || top.type === "failure" || top.tick === "answered") {
    const tone = top.type === "failure" ? "danger" : top.type === "result" ? "success" : "muted";
    return (
      <View className="flex-row flex-wrap items-center gap-2">
        <Cell icon={ZEN_TYPE_ICONS[top.type]} tone={tone}>
          {top.type === "secret" && top.infoItem !== undefined
            ? gt({
                context: "a sign-in request closed before the user answered it",
              })`Sign-in lapsed`
            : typeLabel(top.type)}
        </Cell>
        {top.open || top.tick === null ? null : <Tick tick={top.tick} />}
        <Cell>{time(top.seenAt ?? top.at)}</Cell>
      </View>
    );
  }
  if (top.eta !== undefined) {
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityHint={gt`Shows how its etas went`}
        hitSlop={8}
        onPress={props.onOpenEta}
        className="-mx-1.5 -my-0.5 rounded-md px-1.5 py-0.5 active:bg-subtle"
      >
        <EtaCell item={top} now={props.now} />
      </Pressable>
    );
  }
  if (top.type === "owed") {
    return (
      <Cell icon="quote.opening" tone={top.stale === true ? "warning" : "muted"}>
        {gt`Owed ${{ age: age(top.owedMinutes ?? 0) }}`}
      </Cell>
    );
  }
  return <Cell>{time(top.at)}</Cell>;
}

function SeenMeter(props: { readonly fill: SharedValue<number> }) {
  const { fill } = props;
  const style = useAnimatedStyle(() => ({ width: `${fill.get() * 100}%` }));
  return (
    <View className="absolute inset-x-3 bottom-0.5 h-0.5 overflow-hidden rounded-full bg-subtle">
      <Animated.View className="h-full rounded-full bg-primary" style={style} />
    </View>
  );
}

/** The subagent that holds the row's item, named under it. */
function SubagentLine(props: { readonly item: ZenRowItem | null }) {
  const gt = useGT();
  const subagent = props.item?.subagent;
  if (subagent === undefined) return null;
  return (
    <View className="flex-row items-center gap-1.5">
      <SymbolView name="person.2" size={12} tintColorClassName="accent-icon-muted" />
      <Text textRole="label" className="flex-1 text-foreground-muted">
        {subagent.title ?? gt`Subagent`}
      </Text>
    </View>
  );
}

function Transcript({ id, row }: { id: string; row: Row }) {
  const gt = useGT();
  const { passages } = zenTranscript(row);
  const active = useSyncExternalStore(readAloudController.subscribeHighlight, () => {
    const highlight = readAloudController.getHighlight();
    return highlight?.id === id
      ? passages.findLastIndex((passage) => passage.start <= highlight.word.start)
      : -1;
  });
  return (
    <View className="gap-1">
      {passages.map(({ text, start }, index) => (
        <Pressable
          key={start}
          accessibilityRole="button"
          accessibilityState={{ selected: active === index }}
          className={cn("rounded-lg px-2 py-2", active === index && "bg-subtle")}
          onPress={() => {
            void readAloudController
              .jump(id, start)
              ?.then(() => alertReadAloudError(id, gt`Could not read aloud`));
          }}
        >
          <Text
            textRole="body"
            className={active === index ? "text-foreground" : "text-foreground-secondary"}
          >
            {text}
          </Text>
        </Pressable>
      ))}
    </View>
  );
}

function SourceImage({
  row,
  attachmentId,
  name,
}: {
  row: Row;
  attachmentId: string | null;
  name: string;
}) {
  const gt = useGT();
  const resource = attachmentId ? ({ _tag: "attachment", attachmentId } as const) : null;
  const environmentId = row.thread.environmentId;
  const asset = useAssetUrlState(environmentId, resource);
  if (!resource || asset._tag === "Failure") return <Text>{gt`Image unavailable`}</Text>;
  if (asset._tag !== "Success") return null;
  return (
    <Pressable
      accessibilityRole="link"
      accessibilityLabel={name}
      onPress={() => void tryOpenExternalUrl(asset.url)}
    >
      <Image
        source={assetImageSource(environmentId, resource, asset.url)}
        style={{ width: "100%", height: 156 }}
        contentFit="contain"
      />
    </Pressable>
  );
}

export interface ZenOverviewRowProps {
  readonly audioId: string | null;
  readonly row: Row;
  readonly project: EnvironmentProject | null;
  readonly now: number;
  /** On screen, in an active app: the row is being read. */
  readonly dwelling: boolean;
  readonly viewed: boolean;
  readonly reviewing: boolean;
  readonly onSeen: (items: ReadonlyArray<ClientInfoItem>) => void;
  readonly onOpen: () => void;
  readonly onOpenEta: () => void;
}

/** A server-side seen flag carries no information about which surface showed the item. */
function resultItems(row: Row): ReadonlyArray<ClientInfoItem> {
  const top = row.top;
  if (top === null || (top.type !== "result" && top.type !== "failure")) return [];

  return top.infoItem === undefined ? [] : [top.infoItem];
}

/** One session: what it is, the one state it knows, its item, and what can be done in place. */
export function ZenOverviewRow(props: ZenOverviewRowProps) {
  const gt = useGT();
  const { row } = props;
  const top = row.top;
  const colors = useZenColors();
  const delivery = useZenDelivery(row.key);
  const unconfirmed = delivery?.state === "unconfirmed";
  const failed = delivery?.state === "failed";
  const typeLabel = useTypeLabel();
  const received = top?.tick === "answered";
  const [expanded, setExpanded] = useState(false);
  const context = zenContext(row);
  const playing = useSyncExternalStore(
    readAloudController.subscribe,
    () => props.audioId !== null && readAloudController.isReading(props.audioId),
  );
  const { fill, active } = useSeenDwell({
    items: resultItems(row),
    dwelling: props.dwelling,
    onSeen: props.onSeen,
  });
  const project = props.project;
  const task = top ? top.text : row.turnEnd?.lastMessage;
  const source = top?.sourceText;
  const content = zenSourceContent(source ?? "", top?.infoItem);
  const link =
    top && (top.type === "result" || top.type === "failure") && top.url && isWebUrl(top.url)
      ? top.url
      : null;
  const ended = row.sessionEnded;
  return (
    <View className="gap-5 px-5 pb-6 pt-3">
      <Pressable
        accessibilityRole={ended === null ? "button" : "none"}
        accessibilityHint={ended === null ? gt`Opens the session` : undefined}
        disabled={ended !== null}
        onPress={props.onOpen}
        className="min-h-12 android:min-h-[48px] flex-row items-center gap-3 active:opacity-60"
      >
        <SymbolView name="folder" size={17} tintColor={colors.muted} />
        <View className="min-w-0 flex-1">
          <Text textRole="footnote" style={{ color: colors.muted }}>
            {[project?.title, row.title ?? gt`Unknown session`].filter(Boolean).join(" / ")}
          </Text>
          {top?.subagent?.title !== row.title ? <SubagentLine item={top} /> : null}
        </View>
        {ended === null ? (
          <SymbolView name="arrow.up.right" size={16} tintColorClassName="accent-icon-muted" />
        ) : (
          <Cell icon="archivebox">
            {ended === "archived"
              ? gt({ context: "the session that owes this was archived" })`Archived`
              : gt({ context: "the session that owes this was deleted" })`Deleted`}
          </Cell>
        )}
      </Pressable>
      <View className="gap-3">
        {received || failed || unconfirmed || props.reviewing ? (
          <View className="flex-row items-center gap-2">
            <SymbolView
              name={
                failed
                  ? "exclamationmark.circle"
                  : received
                    ? "checkmark.circle"
                    : unconfirmed
                      ? "questionmark.circle"
                      : "arrow.up.circle"
              }
              size={20}
              tintColor={failed ? colors.red : unconfirmed ? colors.gold : colors.mint}
            />
            <Text
              textRole="largeTitle"
              className="flex-1 font-t3-medium"
              style={{ color: colors.ink }}
            >
              {failed
                ? typeLabel("failure")
                : received
                  ? gt`Answer received`
                  : unconfirmed
                    ? gt`Delivery unconfirmed`
                    : gt`Send this answer?`}
            </Text>
          </View>
        ) : null}
        <View className="flex-row flex-wrap items-center gap-2">
          <StateCell row={row} now={props.now} onOpenEta={props.onOpenEta} />
          {row.snoozed ? <Cell icon="alarm">{gt`Snoozed`}</Cell> : null}
        </View>
        {playing && props.audioId ? (
          <Transcript id={props.audioId} row={row} />
        ) : (
          <>
            {task ? (
              <Text
                selectable
                accessibilityRole="header"
                textRole={props.reviewing || received || task.length > 180 ? "body" : "largeTitle"}
                style={{ color: props.reviewing || received ? colors.muted : colors.ink }}
                className={
                  top?.type === "approval" && task.length > 180
                    ? "rounded-xl bg-subtle p-4 font-mono"
                    : task.length > 180
                      ? "leading-relaxed"
                      : "font-t3-medium"
                }
              >
                {task}
              </Text>
            ) : null}
            {top?.progress ? (
              <Text selectable textRole="body" className="text-foreground-secondary">
                {top.progress}
              </Text>
            ) : null}
            {top?.infoItem?.answer !== undefined ? (
              <View className="flex-row items-start gap-2 rounded-xl bg-subtle p-4">
                <SymbolView
                  name="checkmark.circle"
                  size={20}
                  tintColorClassName="accent-primary-text"
                />
                <Text selectable textRole="body" className="flex-1 font-t3-medium">
                  {top.infoItem.answer}
                </Text>
              </View>
            ) : null}
          </>
        )}
      </View>
      {top ? <ZenRowControls key={top.key} item={top} thread={row.thread} /> : null}
      {link ? (
        <Button
          tone="primary"
          icon="arrow.up.right"
          label={gt({ context: "verb, opens the page where the user acts" })`Open`}
          onPress={() => void tryOpenExternalUrl(link)}
        />
      ) : null}
      {top?.type === "result" || top?.type === "failure" ? (
        <View className="flex-row items-center gap-2">
          <SymbolView
            name={props.viewed ? "eye" : "questionmark.circle"}
            size={17}
            tintColor={colors.muted}
          />
          <Text textRole="footnote" style={{ color: colors.muted }}>
            {props.viewed ? gt`Viewed in Zen` : gt`Read status unknown`}
          </Text>
        </View>
      ) : null}
      {!props.reviewing && source && source !== task ? (
        <View className="gap-2">
          <Text textRole="headline" className="font-t3-medium">{gt`Original request`}</Text>
          <Text textRole="body" selectable>
            {content.words}
          </Text>
          {content.images.map((image, index) => (
            <SourceImage key={JSON.stringify([image.attachmentId, index])} row={row} {...image} />
          ))}
        </View>
      ) : null}
      {!props.reviewing && context.length ? (
        <View className="gap-3 border-t border-border-subtle">
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded }}
            onPress={() => setExpanded(!expanded)}
            className="min-h-12 android:min-h-[48px] flex-row items-center gap-2 active:opacity-60"
          >
            <Text
              textRole="footnote"
              className="flex-1 font-t3-medium text-foreground-secondary"
            >{gt`Source & context`}</Text>
            <SymbolView
              name={expanded ? "chevron.up" : "chevron.down"}
              size={16}
              tintColorClassName="accent-icon-muted"
            />
          </Pressable>
          {expanded ? (
            <>
              {context.map((item) => (
                <View key={item.key} className="gap-2 border-l-2 border-border pl-3">
                  <Text selectable textRole="body" className="text-foreground-secondary">
                    {item.text}
                  </Text>
                  {item.answer !== undefined ? (
                    <Text selectable textRole="body" className="font-t3-medium">
                      {item.answer}
                    </Text>
                  ) : null}
                </View>
              ))}
            </>
          ) : null}
        </View>
      ) : null}
      {ended === null ? (
        <Pressable
          accessibilityRole="button"
          onPress={props.onOpen}
          className="min-h-14 flex-row items-center gap-3 border-t border-border-subtle active:opacity-60"
        >
          <SymbolView name="bubble.left.and.bubble.right" size={20} tintColor={colors.ink} />
          <Text textRole="body" className="flex-1">{gt`Source conversation`}</Text>
          <SymbolView name="chevron.right" size={17} tintColor={colors.muted} />
        </Pressable>
      ) : null}
      {active ? <SeenMeter fill={fill} /> : null}
    </View>
  );
}
