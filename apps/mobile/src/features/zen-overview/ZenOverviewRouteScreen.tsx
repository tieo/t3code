import { zenReading } from "./zenReading";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { ZenPauseContext, ZenReviewContext, ZenRowControls } from "./ZenRowControls";
import { DictationField } from "../voice-input/DictationField";
import { useVoiceInputController } from "../voice-input/useVoiceInputController";
import { useReadAloudSettings } from "../read-aloud/useReadAloudSettings";
import { ReadAloudButton } from "../read-aloud/ReadAloudButton";
import { ReadAloudBar } from "../read-aloud/ReadAloudBar";
import { readAloudController } from "../read-aloud/playback";
import { zenTranscript, zenMove, zenTopics } from "@t3tools/client-runtime/state/zen-overview";
import { LegendList } from "@legendapp/list/react-native";
import { canSee, type ClientInfoItem } from "@t3tools/client-runtime/state/info-items";
import type { ZenOverviewRow as Row } from "@t3tools/client-runtime/state/zen-overview";
import {
  StackActions,
  useIsFocused,
  useNavigation,
  useNavigationState,
} from "@react-navigation/native";
import { useGT } from "gt-react-native";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Pressable, View } from "react-native";

import { AppBar } from "../../components/ui/AppBar";
import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Chip } from "../../components/ui/Chip";
import { useHardwareBack } from "../../lib/backHandler";
import { useZenColors } from "./ZenStyle";
import { ZenQueueRow } from "./ZenQueueRow";
import { groupZenTopics, sectionOrder, zenViewKey, type Section } from "./zenSections";
import { m } from "../../i18n/messages";
import { useAppActive } from "../../lib/appState";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { useProjects } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { startOpeningEnvironmentThread } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildHomeListFilterMenuItems } from "../home/home-list-filter-menu";
import { createItemReporter, SEEN_BATCH_MS, type ItemReport } from "./zenSeen";
import { ZenOverviewRow } from "./ZenOverviewRow";
import { useZenOverview } from "./useZenOverview";

type ListRow =
  | { kind: "history"; key: string }
  | {
      kind: "section";
      key: string;
      section: Section;
      count: number;
      expanded: boolean;
      fold: boolean;
    }
  | {
      kind: "row";
      key: string;
      section: Section;
      row: Row;
      first: boolean;
      sameThread: boolean;
      last: boolean;
    };

const sectionIcons: Record<Section, AppSymbolName> = {
  need: "hand.raised",
  later: "clock",
  res: "text.bubble.fill",
  answers: "checkmark.circle",
  viewed: "eye",
  unknown: "questionmark.circle",
  owed: "quote.opening",
  run: "clock",
  quiet: "circle.dashed.inset.filled",
};

// Each item goes to the server once per app run, however often the lists change.
const reportSeen = createItemReporter(SEEN_BATCH_MS);

function NavigationAction(props: { label: string; onPress: () => void; disabled?: boolean }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled: Boolean(props.disabled) }}
      disabled={props.disabled}
      onPress={props.onPress}
      className="min-h-12 min-w-12 items-center justify-center px-2 active:opacity-60"
    >
      <Text
        textRole="footnote"
        className={
          props.disabled ? "text-foreground-muted" : "font-t3-medium text-foreground-secondary"
        }
      >
        {props.label}
      </Text>
    </Pressable>
  );
}

export function ZenOverviewRouteScreen() {
  const gt = useGT();
  const navigation = useNavigation();
  const fromChat = useNavigationState((state) => {
    const previous = state.routes[state.index - 1];
    return previous?.name === "Thread" ? previous.params : undefined;
  });
  const { overview, hosts, unknownMachines, now } = useZenOverview();
  const shownNames = hosts.options
    .filter((option) => hosts.shown.includes(option.environmentId))
    .map((option) => option.label)
    .join(", ");
  const projects = useProjects();
  const appActive = useAppActive();
  const focused = useIsFocused();
  const colors = useZenColors();
  const insets = useSafeAreaInsets();
  const [showHistory, setShowHistory] = useState(false);
  const [expanded, setExpanded] = useState<Section[]>([]);
  const [detail, setDetail] = useState<string | null>();
  const [review, setReview] = useState<string | null>(null);
  const [offset, setOffset] = useState(0);
  const listOffset = useRef(0);

  const markSeen = useAtomCommand(serverEnvironment.markInfoItemsSeen, {
    label: "info items seen",
  });
  const sendSeen: ItemReport = async (environmentId, itemIds) =>
    (await markSeen({ environmentId, input: { itemIds: [...itemIds] } }))._tag === "Success";

  const topics = zenTopics(overview.sections, { history: true });
  const { cursor, viewed, choices, delivery } = useSyncExternalStore(
    zenReading.subscribe,
    zenReading.snapshot,
  );
  const deferred = new Set(cursor.later);
  const views = new Set(viewed);
  const groups = groupZenTopics(topics, deferred, views);
  const actions = groups.get("need") ?? [];
  // Undefined waits for the first actionable topic. Null is an explicit return to the queue.
  const initial =
    (fromChat && "threadId" in fromChat && "environmentId" in fromChat
      ? actions.find(
          ({ thread }) =>
            thread.threadId === fromChat.threadId &&
            thread.environmentId === fromChat.environmentId,
        )
      : undefined) ??
    actions[0] ??
    groups.get("res")?.[0];
  if (detail === undefined && initial) {
    setDetail(initial.key);
    setReview(delivery?.[initial.key]?.option ?? null);
  }
  const current =
    detail === null || detail === undefined
      ? null
      : (topics.find((row) => row.key === detail || row.top?.key === detail) ?? null);
  const index = !current;
  const top = current?.top;
  const hasOptions =
    top?.open &&
    ((top.infoItem && (top.type === "decide" || top.type === "secret")) ||
      (top.requestId !== undefined && top.inlineAnswer !== undefined));
  const target = top?.open && top.type === "decide" && top.infoItem ? top : null;
  const reply = target ? (zenReading.snapshot().replies?.[target.key] ?? "") : "";
  const reviewing =
    !!top &&
    !!hasOptions &&
    review !== null &&
    (reply.trim() ? reply : choices[top.key]) === review;
  const [caret, setCaret] = useState<{
    key: string;
    selection: { start: number; end: number };
  } | null>(null);
  const editReply = (text: string) => {
    if (target) zenReading.reply(target.key, text);
  };
  const selection =
    target && caret?.key === target.key
      ? caret.selection
      : { start: reply.length, end: reply.length };
  const select = (value: typeof selection) => {
    if (target) setCaret({ key: target.key, selection: value });
  };
  const voice = useVoiceInputController({
    ownerKey: target ? "zen:" + target.key : null,
    label: gt`Reply…`,
    environmentId: target?.infoItem?.environmentId ?? null,
    selection,
    hidden: !target || reviewing,
    readDraftMessage: () => (target ? (zenReading.snapshot().replies?.[target.key] ?? "") : null),
    onChangeDraftMessage: editReply,
    onChangeSelection: select,
  });
  const settings = useReadAloudSettings();
  const openSettings = () => navigation.navigate("SettingsVoice");
  const reviewContext = {
    colors,
    reviewing,
    onReview: setReview,
    reply,
    recording: voice.blocksSubmission,
  };
  const back = () => {
    if (reviewing) setReview(null);
    else if (current) {
      setReview(null);
      setDetail(null);
    } else navigation.goBack();
  };
  useHardwareBack(!index, () => {
    back();
    return true;
  });
  const onSeen = (seen: ReadonlyArray<ClientInfoItem>) => {
    if (current && !views.has(zenViewKey(current))) zenReading.viewed(zenViewKey(current));
    reportSeen(
      seen.filter((item) => item.state === "stored" || item.state === "delivered"),
      sendSeen,
    );
  };
  const open = (key: string) => {
    if (index) setOffset(listOffset.current);
    zenReading.move({ ...cursor, key });
    setDetail(key);
    setReview(delivery?.[key]?.option ?? null);
  };
  const position = actions.findIndex((row) => row.key === current?.key);
  const page = (delta: number) =>
    open(actions[(position + delta + actions.length) % actions.length]!.key);
  const audioId = current
    ? `${current.thread.environmentId}:${current.thread.threadId}:zen:${current.key}`
    : null;
  const transcript = current ? zenTranscript(current) : null;
  const markdown = transcript?.markdown;
  const visibleAudio = focused && !index && !reviewing ? audioId : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- release a replaced transcript, including a late synthesis request
  useEffect(
    () => () => {
      if (audioId && markdown) readAloudController.interrupt(audioId, "stop");
    },
    [audioId, markdown],
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- retain the playhead behind the queue or another screen
  useEffect(() => {
    if (audioId && !visibleAudio) readAloudController.interrupt(audioId, "pause");
  }, [audioId, visibleAudio]);
  const move = (action: Parameters<typeof zenMove>[2]) => {
    const next = zenMove(topics, { ...cursor, key: current?.key ?? null }, action);
    zenReading.move(next);
    setReview(next.key ? (delivery?.[next.key]?.option ?? null) : null);
    setDetail(next.key);
    setOffset(0);
  };
  const rows: ListRow[] = [];
  const isPrimary = (section: Section) =>
    section === "need" || section === "res" || section === "later";
  const firstSecondary = sectionOrder.find((section) => !isPrimary(section) && groups.has(section));
  if (index)
    for (const section of sectionOrder) {
      if (section === firstSecondary) rows.push({ kind: "history", key: "history" });
      if (!showHistory && !isPrimary(section)) continue;
      const items = groups.get(section);
      if (!items?.length) continue;
      const fold = section !== "need";
      const show = !fold || expanded.includes(section);
      rows.push({
        kind: "section",
        key: "section:" + section,
        section,
        count: items.length,
        fold,
        expanded: show,
      });
      if (show)
        items.forEach((row, i) =>
          rows.push({
            kind: "row",
            key: row.key,
            row,
            section,
            first: i === 0,
            sameThread:
              items[i - 1]?.thread.environmentId === row.thread.environmentId &&
              items[i - 1]?.thread.threadId === row.thread.threadId,
            last: i === items.length - 1,
          }),
        );
    }
  const projectsByKey = new Map(
    projects.map((project) => [`${project.environmentId}:${project.id}`, project]),
  );
  const reading = canSee({ visible: appActive, focused });
  const sectionTitle: Record<Section, string> = {
    later: gt`Later`,
    answers: gt`Answers received`,
    viewed: gt`Viewed in Zen`,
    unknown: gt`Read status unknown`,
    need: gt({ context: "Zen overview section, sessions waiting on the user" })`Needs you`,
    res: gt({ context: "Zen overview section, results not read yet" })`New results`,
    owed: gt({ context: "Zen overview section, answers agents owe the user" })`Owed you`,
    run: gt({ context: "Zen overview section, sessions at work" })`Running`,
    quiet: gt({ context: "Zen overview section, sessions with nothing new" })`Quiet`,
  };
  const openSession = (row: Row) => {
    startOpeningEnvironmentThread(row.thread.environmentId, row.thread.threadId);
    navigation.dispatch(
      StackActions.push("Thread", {
        environmentId: row.thread.environmentId,
        threadId: row.thread.threadId,
      }),
    );
  };
  const openEta = (row: Row) =>
    navigation.dispatch(
      StackActions.push("ZenEtaHistory", {
        environmentId: row.thread.environmentId,
        threadId: row.thread.threadId,
      }),
    );

  const projectFor = (row: Row) =>
    row.projectId === null
      ? null
      : (projectsByKey.get(`${row.thread.environmentId}:${row.projectId}`) ?? null);
  const canUndo = topics.some((topic) => deferred.has(topic.key));
  const listen =
    visibleAudio && transcript?.markdown && !voice.isBusy ? (
      settings.provider === "off" ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Voice`}
          className="size-11 items-center justify-center"
          onPress={openSettings}
        >
          <SymbolView
            name="headphones"
            size={21}
            tintColorClassName="accent-foreground-secondary"
          />
        </Pressable>
      ) : (
        <ReadAloudButton
          id={visibleAudio}
          text={transcript.markdown}
          responseAt={transcript.responseAt}
          buttonSize={44}
          iconSize={21}
          headphones
        />
      )
    ) : null;
  const header = (
    <View className="gap-2 px-4 pb-1 pt-2">
      <View className="flex-row flex-wrap items-center gap-1">
        {!index || hosts.shown.length === 0 ? null : (
          <Chip
            icon="desktopcomputer"
            trailingIcon="xmark"
            selected
            label={shownNames}
            accessibilityLabel={gt`Showing ${{ host: shownNames }} only. Shows every host`}
            onPress={() => hosts.show(null)}
          />
        )}
        {!reviewing && canUndo ? (
          <NavigationAction label={gt`Undo`} onPress={() => move("undo")} />
        ) : null}
      </View>
      {unknownMachines.length === 0 ? null : (
        <View className="flex-row items-center gap-2">
          <SymbolView name="wifi.slash" size={14} tintColorClassName="accent-icon-muted" />
          <Text textRole="caption" className="flex-1 text-foreground-muted">
            {gt`Not known yet: ${{ machines: unknownMachines.join(", ") }}`}
          </Text>
        </View>
      )}
      {index &&
        overview.global.map((item) => (
          <View
            key={`${item.environmentId}:${item.itemId}`}
            className="flex-row items-center gap-2 rounded-lg bg-subtle px-2.5 py-1.5"
          >
            <SymbolView
              name={item.kind === "failure" ? "exclamationmark.triangle" : "info.circle"}
              size={13}
              tintColorClassName={
                item.kind === "failure" ? "accent-danger-foreground" : "accent-icon-muted"
              }
            />
            <Text textRole="label" selectable className="flex-1 text-foreground-secondary">
              {item.text}
            </Text>
          </View>
        ))}
    </View>
  );

  const title = gt({ context: "page title, the overview of every session" })`Zen`;
  const clear =
    index &&
    hosts.options.length > 0 &&
    !unknownMachines.length &&
    !actions.length &&
    !canUndo &&
    !groups.has("res") &&
    !overview.global.length;

  return (
    <View collapsable={false} className="flex-1" style={{ backgroundColor: colors.bg }}>
      <AppBar
        title={title}
        titleContent={
          <View className="flex-row items-center gap-2">
            <View
              className="size-8 items-center justify-center rounded-xl"
              style={{ backgroundColor: colors.wash }}
            >
              <SymbolView name="water.waves" size={22} weight="bold" tintColor={colors.zen} />
            </View>
            <Text textRole="headline" className="font-t3-medium">
              {title}
            </Text>
          </View>
        }
        trailing={
          !reviewing && position >= 0 && actions.length > 1 ? (
            <View className="flex-row items-center">
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt`Previous`}
                className="size-11 items-center justify-center"
                onPress={() => page(-1)}
              >
                <SymbolView name="chevron.left" size={20} tintColor={colors.ink} />
              </Pressable>
              <Text textRole="footnote" style={{ color: colors.muted }}>
                {position + 1} / {actions.length}
              </Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt`Next`}
                className="size-11 items-center justify-center"
                onPress={() => page(1)}
              >
                <SymbolView name="chevron.right" size={20} tintColor={colors.ink} />
              </Pressable>
            </View>
          ) : null
        }
        actions={
          index && fromChat
            ? [
                {
                  accessibilityLabel: gt`Return to chat`,
                  icon: "bubble.left.and.bubble.right",
                  onPress: back,
                },
              ]
            : []
        }
        onBack={back}
        guardBack={!index}
        menus={
          hosts.options.length < 2 && hosts.shown.length === 0
            ? []
            : [
                {
                  title: gt`Filter hosts`,
                  icon: "line.3.horizontal.decrease",
                  items: buildHomeListFilterMenuItems(
                    {
                      environments: hosts.options,
                      projects: [],
                      shownEnvironmentIds: hosts.shown,
                      selectedProjectKey: null,
                      onEnvironmentChange: hosts.show,
                      onProjectChange: () => {},
                    },
                    m,
                  ),
                },
              ]
        }
      />

      {!index && current ? (
        <>
          <NativeScrollView
            key={JSON.stringify([current.key, reviewing])}
            className="flex-1"
            contentInsetAdjustmentBehavior="automatic"
            contentContainerStyle={{ flexGrow: 1 }}
          >
            <View className="w-full max-w-3xl grow self-center">
              {(canUndo && !reviewing) || unknownMachines.length > 0 ? header : null}
              <ZenPauseContext.Provider
                value={() => {
                  if (visibleAudio) readAloudController.interrupt(visibleAudio, "pause");
                }}
              >
                <ZenReviewContext.Provider value={{ ...reviewContext, footer: false }}>
                  <ZenOverviewRow
                    audioId={visibleAudio}
                    row={current}
                    project={projectFor(current)}
                    now={now}
                    dwelling={
                      reading &&
                      (!views.has(zenViewKey(current)) ||
                        top?.tick === "stored" ||
                        top?.tick === "delivered")
                    }
                    reviewing={reviewing}
                    viewed={views.has(zenViewKey(current))}
                    onSeen={onSeen}
                    onOpen={() => openSession(current)}
                    onOpenEta={() => openEta(current)}
                  />
                </ZenReviewContext.Provider>
              </ZenPauseContext.Provider>
            </View>
          </NativeScrollView>
          {visibleAudio ? <ReadAloudBar id={visibleAudio} {...current.thread} /> : null}
          {target && !reviewing ? (
            <View className="mx-4 mt-2 rounded-2xl bg-subtle px-3 py-1">
              <DictationField
                key={target.key}
                compact
                placeholder={gt`Reply…`}
                value={reply}
                onChange={editReply}
                selection={selection}
                onChangeSelection={select}
                disabled={false}
                voiceInput={{
                  ...voice,
                  start: () => {
                    if (visibleAudio) readAloudController.interrupt(visibleAudio, "pause");
                    return voice.start();
                  },
                }}
                onSettings={openSettings}
                trailing={listen}
              />
            </View>
          ) : null}
          <View
            className="flex-row flex-wrap items-center gap-3 border-t border-border-subtle px-4 pt-3"
            style={{ paddingBottom: Math.max(insets.bottom, 12) }}
          >
            {reviewing ? (
              <Button tone="secondary" label={gt`Edit`} onPress={back} />
            ) : current.top?.tick === "answered" ? (
              <Button tone="secondary" icon="water.waves" label={title} onPress={back} />
            ) : (
              <Button
                tone="secondary"
                icon="clock"
                label={deferred.has(current.key) ? gt`Resume` : gt`Later`}
                onPress={() => move(deferred.has(current.key) ? "resume" : "later")}
              />
            )}
            {!target ? listen : null}
            {hasOptions && top ? (
              <ZenReviewContext.Provider value={{ ...reviewContext, footer: true }}>
                <ZenRowControls key={top.key} item={top} thread={current.thread} />
              </ZenReviewContext.Provider>
            ) : current.top?.tick === "answered" && actions.length ? (
              <Button label={gt`Next`} onPress={() => open(actions[0]!.key)} />
            ) : (
              <NavigationAction label={gt`Queue`} onPress={back} />
            )}
          </View>
        </>
      ) : (
        <LegendList
          renderScrollComponent={NativeScrollView}
          className="flex-1"
          contentInsetAdjustmentBehavior="automatic"
          contentContainerStyle={{ paddingBottom: insets.bottom + 32 }}
          data={rows}
          extraData={projects}
          estimatedItemSize={64}
          getItemType={(row) => row.kind}
          keyExtractor={(row) => row.key}
          initialScrollOffset={offset}
          onScroll={(event) => {
            listOffset.current = Math.max(0, event.nativeEvent.contentOffset.y);
          }}
          ListHeaderComponent={
            <>
              {header}
              {clear ? (
                <View className="items-center gap-3 py-12">
                  <SymbolView name="checkmark.circle" size={38} tintColor={colors.mint} />
                  <Text textRole="title" style={{ color: colors.ink }}>{gt`All caught up`}</Text>
                </View>
              ) : null}
            </>
          }
          renderItem={({ item }) => {
            if (item.kind === "history")
              return (
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ expanded: showHistory }}
                  onPress={() => setShowHistory(!showHistory)}
                  className="mx-[18px] min-h-[52px] flex-row items-center gap-2"
                  style={{ borderTopWidth: 1, borderTopColor: colors.line }}
                >
                  <SymbolView name="clock" size={20} tintColor={colors.muted} />
                  <Text
                    textRole="body"
                    className="flex-1"
                    style={{ color: colors.ink }}
                  >{gt`History`}</Text>
                  <SymbolView
                    name={showHistory ? "chevron.up" : "chevron.down"}
                    size={18}
                    tintColor={colors.muted}
                  />
                </Pressable>
              );
            if (item.kind === "row")
              return (
                <ZenQueueRow
                  {...item}
                  project={projectFor(item.row)?.title}
                  now={now}
                  onPress={() => open(item.row.key)}
                />
              );
            const id = item.section;
            return (
              <Pressable
                disabled={!item.fold}
                accessibilityRole={item.fold ? "button" : "header"}
                accessibilityState={item.fold ? { expanded: item.expanded } : undefined}
                onPress={() =>
                  setExpanded((old) =>
                    old.includes(id) ? old.filter((key) => key !== id) : [...old, id],
                  )
                }
                className="mx-[18px] min-h-[52px] flex-row items-center gap-2"
                style={{ borderTopWidth: item.fold ? 1 : 0, borderTopColor: colors.line }}
              >
                {item.fold ? (
                  <SymbolView name={sectionIcons[id]} size={20} tintColor={colors.muted} />
                ) : null}
                <Text
                  textRole="body"
                  className="shrink font-t3-medium"
                  style={{ color: colors.ink, fontSize: item.fold ? 15 : 17 }}
                >
                  {sectionTitle[id]}
                </Text>
                {item.fold ? <View className="flex-1" /> : null}
                <Text textRole="footnote" style={{ color: colors.muted }}>
                  {item.count}
                </Text>
                {item.fold ? (
                  <SymbolView
                    name={item.expanded ? "chevron.up" : "chevron.down"}
                    size={18}
                    tintColor={colors.muted}
                  />
                ) : null}
              </Pressable>
            );
          }}
          showsVerticalScrollIndicator={false}
        />
      )}
    </View>
  );
}
