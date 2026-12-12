import { readAloudController } from "../read-aloud/playback";
import { alertReadAloudError } from "../read-aloud/ReadAloudButton";
import { useState, useSyncExternalStore } from "react";
import { Button } from "../../components/ui/Button";
import { zenContext, zenTranscript } from "@t3tools/client-runtime/state/zen-overview";
import { formatEta, type ClientInfoItem } from "@t3tools/client-runtime/state/info-items";
import type {
  ZenItemType,
  ZenOverviewRow as Row,
  ZenRowItem,
  ZenSectionId,
  ZenTick,
} from "@t3tools/client-runtime/state/zen-overview";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { useGT } from "gt-react-native";
import type { ReactNode } from "react";
import { Pressable, View } from "react-native";
import Animated, { useAnimatedStyle, type SharedValue } from "react-native-reanimated";

import { ProjectFavicon } from "../../components/ProjectFavicon";
import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { cn } from "../../lib/cn";
import { useSeenDwell } from "./zenSeen";
import { ZenRowControls } from "./ZenRowControls";

export const ZEN_TYPE_ICONS: Record<ZenItemType, AppSymbolName> = {
  question: "questionmark.bubble",
  approval: "exclamationmark.shield",
  secret: "key",
  decide: "signpost.right",
  act: "hand.tap",
  result: "flag",
  failure: "exclamationmark.triangle",
  owed: "quote.opening",
  status: "clock",
};

const NEED_TYPES: ReadonlySet<ZenItemType> = new Set([
  "question",
  "approval",
  "secret",
  "decide",
  "act",
]);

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
function Tick(props: { readonly tick: ZenTick }) {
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
  if (top.open) {
    return (
      <Cell icon={ZEN_TYPE_ICONS[top.type]} tone="warning">
        <View className="flex-row items-center gap-1">
          <Text textRole="label" className="text-warning-foreground">
            {top.type === "secret" && top.infoItem !== undefined
              ? gt({
                  context: "a sign-in request closed before the user answered it",
                })`Sign-in lapsed`
              : typeLabel(top.type)}
          </Text>
          {top.tick === null ? null : <Tick tick={top.tick} />}
        </View>
      </Cell>
    );
  }
  if (top.type === "result" || top.type === "failure") {
    if (top.tick === "stored" || top.tick === "delivered") {
      return (
        <Cell icon={ZEN_TYPE_ICONS[top.type]} tone={top.type === "result" ? "success" : "danger"}>
          <View className="flex-row items-center gap-1">
            <Text
              textRole="label"
              className={
                top.type === "result" ? "text-adaptive-emerald-600-400" : "text-danger-foreground"
              }
            >
              {typeLabel(top.type)}
            </Text>
            <Tick tick={top.tick} />
          </View>
        </Cell>
      );
    }
    return (
      <Cell>
        <View className="flex-row items-center gap-1">
          {top.tick === null ? null : <Tick tick={top.tick} />}
          <Text textRole="label" className="tabular-nums text-foreground-muted">
            {time(top.seenAt ?? top.at)}
          </Text>
        </View>
      </Cell>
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
      <Text textRole="label" numberOfLines={1} className="flex-1 text-foreground-muted">
        {subagent.title ?? gt`Subagent`}
      </Text>
    </View>
  );
}

function RowBody(props: { readonly row: Row }) {
  const { row } = props;
  const top = row.top;
  if (top === null) {
    const last = row.turnEnd?.lastMessage ?? "";
    return last === "" ? null : (
      <Text textRole="footnote" numberOfLines={1} className="text-foreground-muted">
        {last}
      </Text>
    );
  }
  if (top.type === "owed") {
    return (
      <>
        <View className="flex-row items-start gap-1.5">
          <SymbolView
            name="quote.opening"
            size={13}
            tintColorClassName="accent-adaptive-violet-600-400"
          />
          <Text textRole="footnote" selectable className="flex-1 text-foreground-muted">
            {top.text}
          </Text>
        </View>
        {top.progress === undefined ? null : (
          <Text textRole="footnote" selectable className="text-foreground-secondary">
            {top.progress}
          </Text>
        )}
      </>
    );
  }
  if (top.text === "") return null;
  const read = !top.open && top.tick === "seen";
  return (
    <Text
      textRole="footnote"
      selectable
      className={read ? "text-foreground-muted" : "text-foreground-secondary"}
    >
      {top.text}
    </Text>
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
            textRole="footnote"
            className={active === index ? "text-foreground" : "text-foreground-secondary"}
          >
            {text}
          </Text>
        </Pressable>
      ))}
    </View>
  );
}

export interface ZenOverviewRowProps {
  readonly audioId: string | null;
  readonly row: Row;
  /** The section the row shows in, which differs from its own while a read result is kept. */
  readonly section: ZenSectionId;
  readonly project: EnvironmentProject | null;
  readonly now: number;
  /** On screen, in an active app: the row is being read. */
  readonly dwelling: boolean;
  readonly onSeen: (items: ReadonlyArray<ClientInfoItem>) => void;
  readonly onOpen: () => void;
  readonly onOpenEta: () => void;
}

/** Unread results and failures of a row; reading the row marks them seen. */
function unseenOf(row: Row): ReadonlyArray<ClientInfoItem> {
  const top = row.top;
  if (top === null || (top.type !== "result" && top.type !== "failure")) return [];
  if (top.tick !== "stored" && top.tick !== "delivered") return [];
  return top.infoItem === undefined ? [] : [top.infoItem];
}

/** One session: what it is, the one state it knows, its item, and what can be done in place. */
export function ZenOverviewRow(props: ZenOverviewRowProps) {
  const gt = useGT();
  const { row } = props;
  const top = row.top;
  const [expanded, setExpanded] = useState(false);
  const context = zenContext(row);
  const playing = useSyncExternalStore(
    readAloudController.subscribe,
    () => props.audioId !== null && readAloudController.isReading(props.audioId),
  );
  const { fill, active } = useSeenDwell({
    items: unseenOf(row),
    dwelling: props.dwelling,
    onSeen: props.onSeen,
  });
  const bar =
    props.section === "need"
      ? "bg-warning-foreground"
      : props.section === "res" && (top?.tick === "stored" || top?.tick === "delivered")
        ? top.type === "failure"
          ? "bg-danger-foreground"
          : "bg-adaptive-emerald-600-400"
        : null;
  const dim =
    top !== null && (top.type === "result" || top.type === "failure") && top.tick === "seen";
  const title = row.title ?? gt`Unknown session`;
  // An archived or deleted session has nothing to open; only what it owes stays.
  const ended = row.sessionEnded;
  return (
    <Pressable
      accessibilityRole={ended === null ? "button" : "none"}
      {...(ended === null ? { accessibilityHint: gt`Opens the session` } : {})}
      disabled={ended !== null}
      onPress={props.onOpen}
      className={cn(
        "relative mx-2 gap-1 rounded-xl py-2.5 pl-4 pr-3 active:bg-subtle",
        bar !== null && "bg-subtle/50",
      )}
    >
      {bar === null ? null : (
        <View className={cn("absolute bottom-2.5 left-1 top-2.5 w-[3px] rounded-full", bar)} />
      )}
      <View className="h-5 flex-row items-center gap-2">
        {props.project === null ? null : (
          <ProjectFavicon
            environmentId={props.project.environmentId}
            faviconPath={props.project.faviconPath}
            projectIcon={props.project.projectIcon}
            projectTitle={props.project.title}
            workspaceRoot={props.project.workspaceRoot}
            size={16}
          />
        )}
        <Text
          textRole="body"
          numberOfLines={1}
          className={cn("flex-1", dim ? "text-foreground-muted" : "text-foreground")}
        >
          {title}
        </Text>
        {ended === null ? null : (
          <Cell icon="archivebox">
            {ended === "archived"
              ? gt({ context: "the session that owes this was archived" })`Archived`
              : gt({ context: "the session that owes this was deleted" })`Deleted`}
          </Cell>
        )}
        {row.snoozed ? (
          <View accessible accessibilityLabel={gt`Snoozed`}>
            <SymbolView name="alarm" size={13} tintColorClassName="accent-icon-muted" />
          </View>
        ) : null}
        {row.marks.map((type, index) => (
          <SymbolView
            // oxlint-disable-next-line react/no-array-index-key -- marks repeat a type and never reorder within a render
            key={`${type}:${index}`}
            name={ZEN_TYPE_ICONS[type]}
            size={13}
            tintColorClassName={
              NEED_TYPES.has(type) ? "accent-warning-foreground" : "accent-icon-muted"
            }
          />
        ))}
        <StateCell row={row} now={props.now} onOpenEta={props.onOpenEta} />
      </View>
      {playing && props.audioId ? (
        <Transcript id={props.audioId} row={row} />
      ) : (
        <>
          {top?.sourceText ? (
            <Text selectable textRole="footnote" className="text-foreground-muted">
              {top.sourceText}
            </Text>
          ) : null}
          <RowBody row={row} />

          {top?.infoItem?.answer !== undefined ? (
            <Text selectable textRole="label">
              {top.infoItem.answer}
            </Text>
          ) : null}
        </>
      )}
      <SubagentLine item={top} />
      {context.length ? (
        <Button
          size="compact"
          tone="secondary"
          label={gt`Source & context`}
          onPress={() => setExpanded(!expanded)}
        />
      ) : null}
      {expanded
        ? context.map((item) => (
            <View key={item.key} className="gap-1">
              <Text selectable textRole="footnote" className="text-foreground-muted">
                {item.text}
              </Text>
              {item.answer !== undefined ? (
                <Text selectable textRole="label">
                  {item.answer}
                </Text>
              ) : null}
            </View>
          ))
        : null}
      {top === null ? null : <ZenRowControls key={top.key} item={top} thread={row.thread} />}
      {active ? <SeenMeter fill={fill} /> : null}
    </Pressable>
  );
}
