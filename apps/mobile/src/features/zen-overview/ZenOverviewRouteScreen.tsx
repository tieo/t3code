import { zenReading } from "./zenReading";
import { ZenPauseContext } from "./ZenRowControls";
import { ReadAloudButton } from "../read-aloud/ReadAloudButton";
import { ReadAloudBar } from "../read-aloud/ReadAloudBar";
import { readAloudController } from "../read-aloud/playback";
import {
  zenTranscript,
  zenFocus,
  zenMove,
  zenTopicSections,
  zenTopics,
} from "@t3tools/client-runtime/state/zen-overview";
import { LegendList } from "@legendapp/list/react-native";
import {
  canSee,
  formatEta,
  SEEN_VISIBLE_RATIO,
  type ClientInfoItem,
} from "@t3tools/client-runtime/state/info-items";
import type {
  ZenOverview,
  ZenOverviewRow as Row,
  ZenSectionId,
} from "@t3tools/client-runtime/state/zen-overview";
import { StackActions, useIsFocused, useNavigation } from "@react-navigation/native";
import { useGT } from "gt-react-native";
import { useEffect, useState, useSyncExternalStore } from "react";
import { Pressable, View } from "react-native";

import { AppBar } from "../../components/ui/AppBar";
import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Chip } from "../../components/ui/Chip";
import { EmptyState } from "../../components/ui/EmptyState";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { m } from "../../i18n/messages";
import { useAppActive } from "../../lib/appState";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { useProjects } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { startOpeningEnvironmentThread } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildHomeListFilterMenuItems } from "../home/home-list-filter-menu";
import { openSettings } from "../settings/settings-navigation";
import { createItemReporter, SEEN_BATCH_MS, type ItemReport } from "./zenSeen";
import { ZenOverviewRow } from "./ZenOverviewRow";
import { useZenOverview } from "./useZenOverview";

type ListRow =
  | {
      readonly kind: "section";
      readonly key: string;
      readonly section: ZenSectionId | "later" | "history";
      readonly count: number;
    }
  | {
      readonly kind: "row";
      readonly key: string;
      readonly section: ZenSectionId;
      readonly row: Row;
    };

const SECTION_ICONS: Record<ZenSectionId, AppSymbolName> = {
  need: "hand.raised",
  res: "flag",
  owed: "quote.opening",
  run: "clock",
  quiet: "circle.dashed.inset.filled",
};

const SECTION_TINTS: Record<ZenSectionId, string> = {
  need: "accent-warning-foreground",
  res: "accent-adaptive-emerald-600-400",
  owed: "accent-adaptive-violet-600-400",
  run: "accent-icon-muted",
  quiet: "accent-icon-muted",
};

// A row counts as on screen while half of it shows; its own dwell timer does the waiting.
const VIEWABILITY = { itemVisiblePercentThreshold: SEEN_VISIBLE_RATIO * 100 };

// Each item goes to the server once per app run, however often the lists change.
const reportSeen = createItemReporter(SEEN_BATCH_MS);

/**
 * A result read while the overview is open stays under New results until the overview closes,
 * so the row the user is reading does not jump away from under them.
 */
function keepReadResults(overview: ZenOverview, openedAt: string) {
  const kept = (row: Row) =>
    row.top !== null &&
    (row.top.type === "result" || row.top.type === "failure") &&
    row.top.tick === "seen" &&
    row.top.seenAt !== undefined &&
    Date.parse(row.top.seenAt) >= Date.parse(openedAt);
  const quiet = overview.sections.find((section) => section.id === "quiet")?.rows ?? [];
  const keep = quiet.filter(kept);
  if (keep.length === 0) return overview.sections;
  return overview.sections.map((section) =>
    section.id === "res"
      ? { ...section, rows: [...section.rows, ...keep] }
      : section.id === "quiet"
        ? { ...section, rows: section.rows.filter((row) => !kept(row)) }
        : section,
  );
}

export function ZenOverviewRouteScreen() {
  const gt = useGT();
  const navigation = useNavigation();
  const locale = useFormattingLocale();
  const { overview, hosts, unknownMachines, now } = useZenOverview();
  const shownNames = hosts.options
    .filter((option) => hosts.shown.includes(option.environmentId))
    .map((option) => option.label)
    .join(", ");
  const projects = useProjects();
  const appActive = useAppActive();
  const focused = useIsFocused();
  const [openedAt] = useState(() => new Date().toISOString());
  const [visibleKeys, setVisibleKeys] = useState<ReadonlySet<string>>(new Set());
  const markSeen = useAtomCommand(serverEnvironment.markInfoItemsSeen, {
    label: "info items seen",
  });
  const sendSeen: ItemReport = async (environmentId, itemIds) =>
    (await markSeen({ environmentId, input: { itemIds: [...itemIds] } }))._tag === "Success";

  const onSeen = (seen: ReadonlyArray<ClientInfoItem>) => reportSeen(seen, sendSeen);

  const source = keepReadResults(overview, openedAt);
  const topics = zenTopics(source, { history: true });
  const { cursor } = useSyncExternalStore(zenReading.subscribe, zenReading.snapshot);
  const [browse, setBrowse] = useState(false);
  const current = zenFocus(topics, cursor);
  const index = browse || !current;
  const audioId = current
    ? `${current.thread.environmentId}:${current.thread.threadId}:zen:${current.key}`
    : null;
  const transcript = current ? zenTranscript(current) : null;
  const markdown = transcript?.markdown;
  const visibleAudio = focused && !index ? audioId : null;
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
    zenReading.move(zenMove(topics, cursor, action));
    setBrowse(false);
  };
  const sections = zenTopicSections(topics, cursor, index ? null : current);

  const rows: ListRow[] = sections.flatMap(({ id, rows: sectionRows }): ListRow[] =>
    sectionRows.length === 0
      ? []
      : [
          { kind: "section", key: `section:${id}`, section: id, count: sectionRows.length },
          ...sectionRows.map((row): ListRow => ({
            kind: "row",
            key: row.key,
            section: row.section,
            row,
          })),
        ],
  );
  const projectsByKey = new Map(
    projects.map((project) => [`${project.environmentId}:${project.id}`, project]),
  );
  const reading = canSee({ visible: appActive, focused });
  const sectionTitle: Record<ZenSectionId, string> = {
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

  const header = (
    <View className="gap-2 px-4 pb-1 pt-2">
      <View className="flex-row flex-wrap items-center gap-2">
        {hosts.shown.length === 0 ? null : (
          <Chip
            icon="desktopcomputer"
            trailingIcon="xmark"
            selected
            label={shownNames}
            accessibilityLabel={gt`Showing ${{ host: shownNames }} only. Shows every host`}
            onPress={() => hosts.show(null)}
          />
        )}
        <Button
          size="compact"
          tone="secondary"
          label={index ? gt`Back` : gt`Queue`}
          onPress={() => (index && !current ? navigation.goBack() : setBrowse(!index))}
        />
        {current && !index ? (
          <>
            {current?.top?.tick !== "answered" ? (
              <Button
                size="compact"
                tone="secondary"
                label={cursor.later.includes(current.key) ? gt`Resume` : gt`Later`}
                onPress={() => move(cursor.later.includes(current.key) ? "resume" : "later")}
              />
            ) : null}
            <Button size="compact" tone="primary" label={gt`Next`} onPress={() => move("next")} />
          </>
        ) : null}
        {visibleAudio && transcript?.markdown ? (
          <ReadAloudButton
            responseAt={transcript.responseAt}
            id={visibleAudio}
            text={transcript.markdown}
            buttonSize={44}
            iconSize={18}
          />
        ) : null}
        {cursor.later.length ? (
          <Button size="compact" tone="secondary" label={gt`Undo`} onPress={() => move("undo")} />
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
      {overview.limits.map((limit) => (
        <Pressable
          key={`${limit.environmentId}:${limit.key}`}
          accessibilityRole="button"
          accessibilityHint={gt`Opens usage and limits`}
          onPress={() => openSettings(navigation, "SettingsUsage")}
          className="min-h-8 flex-row items-center gap-2 rounded-lg bg-warning px-2.5 py-1.5 active:opacity-70"
        >
          <SymbolView name="bolt" size={13} tintColorClassName="accent-warning-foreground" />
          <Text textRole="label" className="font-t3-medium text-warning-foreground">
            {limit.provider}
          </Text>
          <View className="flex-1" />
          <Text textRole="label" className="text-warning-foreground">
            {limit.eta === undefined
              ? gt({ context: "a provider's usage limit is reached" })`Limited`
              : gt`Limited · resets ${{
                  time: formatEta({
                    eta: limit.eta,
                    etaKind: limit.etaKind ?? "estimate",
                    now,
                    locale,
                  }),
                }}`}
          </Text>
        </Pressable>
      ))}
      {overview.global.map((item) => (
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
          <Text textRole="label" numberOfLines={2} className="flex-1 text-foreground-secondary">
            {item.text}
          </Text>
        </View>
      ))}
    </View>
  );

  return (
    <View collapsable={false} className="flex-1 bg-screen">
      <AppBar
        title={gt({ context: "page title, the overview of every session" })`Zen`}
        onBack={() => (browse ? setBrowse(false) : navigation.goBack())}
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
      {visibleAudio && current ? <ReadAloudBar id={visibleAudio} {...current.thread} /> : null}
      <LegendList
        renderScrollComponent={NativeScrollView}
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={{ paddingBottom: 32 }}
        key={index ? "queue" : current.key}
        data={rows}
        extraData={`${reading}:${now}:${[...visibleKeys].join()}`}
        estimatedItemSize={64}
        getItemType={(row) => row.kind}
        keyExtractor={(row) => row.key}
        ListHeaderComponent={header}
        ListEmptyComponent={
          <EmptyState
            variant="plain"
            title={unknownMachines.length === 0 ? gt`No sessions` : gt`Nothing known yet`}
            detail={
              unknownMachines.length === 0
                ? gt`Sessions on your hosts show up here.`
                : gt`Your hosts have not answered yet.`
            }
          />
        }
        viewabilityConfig={VIEWABILITY}
        onViewableItemsChanged={({ viewableItems }) => {
          const next = new Set(
            viewableItems.filter((token) => token.isViewable).map((token) => token.item.key),
          );
          setVisibleKeys((previous) =>
            previous.size === next.size && [...next].every((key) => previous.has(key))
              ? previous
              : next,
          );
        }}
        renderItem={({ item: listRow }) =>
          listRow.kind === "section" ? (
            <View className="flex-row items-center gap-2 px-4 pb-1 pt-4">
              <SymbolView
                name={
                  SECTION_ICONS[
                    listRow.section === "history" || listRow.section === "later"
                      ? "run"
                      : listRow.section
                  ]
                }
                size={14}
                tintColorClassName={
                  SECTION_TINTS[
                    listRow.section === "history" || listRow.section === "later"
                      ? "run"
                      : listRow.section
                  ]
                }
              />
              <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
                {listRow.section === "history"
                  ? gt`History`
                  : listRow.section === "later"
                    ? gt`Later`
                    : sectionTitle[listRow.section]}
              </Text>
              <Text textRole="caption" className="tabular-nums text-foreground-muted">
                {listRow.count}
              </Text>
            </View>
          ) : index ? (
            <Pressable
              accessibilityRole="button"
              className="gap-1 px-5 py-3 active:bg-subtle"
              onPress={() => {
                zenReading.move({ ...cursor, key: listRow.row.key });
                setBrowse(false);
              }}
            >
              <Text textRole="label" numberOfLines={2}>
                {listRow.row.top?.text || listRow.row.title || gt`Unknown session`}
              </Text>
              <Text textRole="caption" className="text-foreground-muted">
                {cursor.later.includes(listRow.key) ? gt`Later` : listRow.row.title}
              </Text>
            </Pressable>
          ) : (
            <ZenPauseContext.Provider
              value={() => {
                if (visibleAudio) readAloudController.interrupt(visibleAudio, "pause");
              }}
            >
              <ZenOverviewRow
                key={listRow.key}
                audioId={visibleAudio}
                row={listRow.row}
                section={listRow.section}
                project={
                  listRow.row.projectId === null
                    ? null
                    : (projectsByKey.get(
                        `${listRow.row.thread.environmentId}:${listRow.row.projectId}`,
                      ) ?? null)
                }
                now={now}
                dwelling={reading && visibleKeys.has(listRow.key)}
                onSeen={onSeen}
                onOpen={() => openSession(listRow.row)}
                onOpenEta={() => openEta(listRow.row)}
              />
            </ZenPauseContext.Provider>
          )
        }
        showsVerticalScrollIndicator={false}
      />
    </View>
  );
}
