import { useAtomValue } from "@effect/atom-react";
import { toggleHiddenValue, type ShownValues } from "@t3tools/client-runtime/state/host-filter";
import {
  zenFocus,
  zenMove,
  zenTopicSections,
  zenTopics,
  type ZenLimitPill,
  type ZenOverviewRow,
  type ZenSectionId,
} from "@t3tools/client-runtime/state/zen-overview";
import type { EnvironmentId } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Platform } from "nitro-ui-core";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import {
  createListDataSource,
  List,
  type ListRenderers,
  Text,
  View,
  type ViewRef,
} from "nitro-ui-renderer";

import { useLocale, useMessages } from "../../i18n/messages.ts";
import { useIsFocused } from "../../lib/screenState.ts";
import { useSecondClock } from "../../lib/useSecondClock.ts";
import { openAppLink } from "../../navigation/rootNavigation.ts";
import { selectSplitDetail, useSplitRole } from "../../navigation/splitView.ts";
import { currentAppState, onAppStateChange } from "../../platform/deviceSignals.ts";
import type { DetailRoutes } from "../../routes.ts";
import { Button } from "../../ui/Button.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { AgendaScreen } from "../agenda/AgendaScreen.tsx";
import { zenReading } from "./zenReading.ts";
import { ListMessage } from "../forge/ForgeUI.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";
import { useTheme } from "../../ui/theme.ts";
import { SeenTracker, SeenTrackerContext } from "./seenTracker.ts";
import { formatAt, SECTION_ICON, sectionTitle } from "./zenPresentation.ts";
import { ZenRow, type ZenRowActions, ZenRowActionsContext } from "./ZenOverviewRow.tsx";
import {
  hostFilterAtom,
  machineLabelsAtom,
  setHiddenHosts,
  unknownHostsAtom,
  zenOverviewAtom,
} from "./zenState.ts";

type HostChips = {
  readonly options: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }>;
  /** The hosts shown: null for every host, an empty list for none. */
  readonly shown: ShownValues<EnvironmentId>;
  readonly hidden: ReadonlyArray<string>;
};

type Rows = {
  limit: { readonly limit: ZenLimitPill };
  host: { readonly hosts: HostChips };
  notice: { readonly text: string };
  section: { readonly section: ZenSectionId | "later" | "history"; readonly count: number };
  row: {
    readonly row: ZenOverviewRow;
    readonly select: () => void;
  };
  empty: Record<string, never>;
};

const NONE = {} as Record<string, never>;
const subscribeAppState = (onChange: () => void) => onAppStateChange(onChange);
const appActive = () => currentAppState() === "active";

function LimitRow(props: { readonly limit: ZenLimitPill }) {
  const theme = useTheme();
  const m = useMessages();
  const locale = useLocale();
  const now = useSecondClock(true, (ms) => Math.floor(ms / 60_000) * 60_000);
  const { limit } = props;
  return (
    <Pressable
      onPress={() => openAppLink({ kind: "usage" })}
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        minHeight: 30,
        marginLeft: 12,
        marginRight: 12,
        marginTop: 4,
        paddingLeft: 10,
        paddingRight: 10,
      }}
      style={{ background: theme.warningBackground, cornerRadius: 8 }}
    >
      <Icon name="gauge.with.needle" size={13} color={theme.warningForeground} />
      <Text fontSize={12} fontWeight="medium" color={theme.warningForeground} numberOfLines={1}>
        {limit.provider}
      </Text>
      <View layout={{ flex: 1 }} />
      <Text fontSize={12} color={theme.warningForeground} numberOfLines={1}>
        {limit.eta === undefined
          ? m(msg({ context: "Zen overview: a provider's usage limit is reached" })`Limited`)
          : m(
              msg({
                context: "Zen overview: a provider's usage limit is reached until a time",
              })`Limited · resets ${{ at: formatAt(limit.eta, now, locale) }}`,
            )}
      </Text>
    </Pressable>
  );
}

/** The host filter the thread list shares: each host shows or hides on a tap. */
function HostRow(props: { readonly hosts: HostChips }) {
  const theme = useTheme();
  const m = useMessages();
  const chips = [
    { id: null, label: m(msg("All environments")), on: props.hosts.shown === null },
    ...props.hosts.options.map((option) => ({
      id: option.environmentId,
      label: option.label,
      on: props.hosts.shown?.includes(option.environmentId) ?? true,
    })),
  ];
  return (
    <View
      layout={{ flexDirection: "row", flexWrap: "wrap", gap: 6, paddingLeft: 12, paddingTop: 6 }}
    >
      {chips.map((chip) => (
        <Pressable
          key={chip.id ?? "all"}
          onPress={() =>
            setHiddenHosts(
              chip.id === null
                ? props.hosts.hidden.filter(
                    (id) => !props.hosts.options.some((option) => option.environmentId === id),
                  )
                : toggleHiddenValue(props.hosts.hidden, chip.id),
            )
          }
          layout={{
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            height: 28,
            paddingLeft: 10,
            paddingRight: 10,
          }}
          style={{
            background: chip.on ? theme.primary : theme.subtle,
            cornerRadius: 14,
          }}
        >
          {chip.id === null ? null : (
            <Icon
              name="server.rack"
              size={12}
              color={chip.on ? theme.primaryForeground : theme.icon}
            />
          )}
          <Text
            fontSize={12}
            color={chip.on ? theme.primaryForeground : theme.foreground}
            numberOfLines={1}
          >
            {chip.label}
          </Text>
        </Pressable>
      ))}
    </View>
  );
}

function NoticeRow(props: { readonly text: string }) {
  const theme = useTheme();
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingLeft: 20,
        paddingRight: 20,
        paddingTop: 6,
      }}
    >
      <Icon name="wifi.slash" size={13} color={theme.iconMuted} />
      <Text fontSize={13} color={theme.secondary} numberOfLines={2} layout={{ flex: 1 }}>
        {props.text}
      </Text>
    </View>
  );
}

function SectionRow(props: {
  readonly section: ZenSectionId | "later" | "history";
  readonly count: number;
}) {
  const theme = useTheme();
  const m = useMessages();
  const color =
    props.section === "need"
      ? theme.warningForeground
      : props.section === "res"
        ? theme.done
        : theme.muted;
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 7,
        paddingLeft: 20,
        paddingRight: 20,
        paddingTop: 14,
        paddingBottom: 4,
      }}
    >
      <Icon
        name={
          SECTION_ICON[
            props.section === "history" || props.section === "later" ? "run" : props.section
          ]
        }
        size={14}
        color={color}
      />
      <Text fontSize={13} fontWeight="medium" color={color}>
        {props.section === "history"
          ? m(msg("History"))
          : props.section === "later"
            ? m(msg("Later"))
            : sectionTitle(props.section, m)}
      </Text>
      <Text fontSize={13} color={theme.secondary}>
        {String(props.count)}
      </Text>
    </View>
  );
}

function EmptyRow() {
  const m = useMessages();
  return (
    <ListMessage
      icon="square.grid.2x2"
      title={m(msg({ context: "Zen overview: no sessions on the shown hosts" })`No sessions`)}
    />
  );
}

const renderers: ListRenderers<Rows> = {
  limit: ({ item }) => <LimitRow limit={item.data.limit} />,
  host: ({ item }) => <HostRow hosts={item.data.hosts} />,
  notice: ({ item }) => <NoticeRow text={item.data.text} />,
  section: ({ item }) => <SectionRow section={item.data.section} count={item.data.count} />,
  row: ({ item }) => <TopicLink {...item.data} />,
  empty: () => <EmptyRow />,
};

function TopicLink({ row, select }: Rows["row"]) {
  const theme = useTheme();
  const m = useMessages();
  return (
    <Pressable onPress={select} layout={{ padding: 14, gap: 4 }}>
      <Text color={theme.foreground} fontSize={15} numberOfLines={2}>
        {row.top?.text || row.title || m(msg("Untitled thread"))}
      </Text>
      {row.top?.text && row.title && row.title !== row.top.text ? (
        <Text color={theme.secondary} fontSize={13} numberOfLines={1}>
          {row.title}
        </Text>
      ) : null}
    </Pressable>
  );
}

export function ZenOverviewScreen() {
  return Platform.OS === "android" ? <AgendaScreen /> : <ZenScreen />;
}

function ZenScreen() {
  const theme = useTheme();
  const m = useMessages();
  const insets = useSafeArea("left", "right", "bottom");
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const role = useSplitRole();
  const overview = useAtomValue(zenOverviewAtom);
  const unknown = useAtomValue(unknownHostsAtom);
  const labels = useAtomValue(machineLabelsAtom);
  const hostFilter = useAtomValue(hostFilterAtom);
  const focused = useIsFocused();
  const active = useSyncExternalStore(subscribeAppState, appActive);
  const [kept, setKept] = useState<ReadonlySet<string>>(() => new Set());

  const cursor = useSyncExternalStore(zenReading.subscribe, () => zenReading.snapshot().cursor);
  const [index, setIndex] = useState(false);
  const topics = zenTopics(overview.sections, { history: true }).map((row) =>
    kept.has(row.key) ? { ...row, section: "res" as const } : row,
  );
  const current = zenFocus(topics, cursor);
  const deferred = current !== null && cursor.later.includes(current.key);
  const move = (action: Parameters<typeof zenMove>[2]) => {
    zenReading.move(zenMove(topics, cursor, action));
    setIndex(false);
  };
  const canStep = !index && current && zenMove(topics, cursor, "next").key !== current.key;
  const canUndo = topics.some((topic) => cursor.later.includes(topic.key));
  const actions: ZenRowActions = {
    openThread: (row) => {
      const holder = row.top?.subagent;
      const thread = holder?.thread ?? row.thread;
      selectSplitDetail<DetailRoutes, "Thread">(navigation, role, "Thread", {
        environmentId: thread.environmentId,
        threadId: thread.threadId,
        title: (holder ? holder.title : row.title) || m(msg("Untitled thread")),
        subtitle: "",
      });
    },
    openEtaHistory: (row, item) =>
      navigation.push("ZenEtaHistory", {
        environmentId: row.thread.environmentId,
        threadId: row.thread.threadId,
        itemKey: item.key,
      }),
    keepSeen: (rowKey) =>
      setKept((current) => (current.has(rowKey) ? current : new Set([...current, rowKey]))),
  };

  const [tracker] = useState(() => new SeenTracker());
  const viewportRef = useRef<ViewRef | null>(null);
  // The tracker polls native frames, outside React.
  useEffect(() => tracker.setReadable(focused && active), [tracker, focused, active]);
  useEffect(() => {
    tracker.measureAgainst(() => viewportRef.current);
    return () => tracker.dispose();
  }, [tracker]);

  const [rows] = useState(() =>
    createListDataSource<Rows>({
      isContentEqualByType: {
        limit: (left, right) =>
          left.data.limit.provider === right.data.limit.provider &&
          left.data.limit.eta === right.data.limit.eta,
        host: (left, right) =>
          (left.data.hosts.shown?.join() ?? null) === (right.data.hosts.shown?.join() ?? null) &&
          left.data.hosts.options.map((option) => option.label).join() ===
            right.data.hosts.options.map((option) => option.label).join(),
        notice: (left, right) => left.data.text === right.data.text,
        section: (left, right) =>
          left.data.section === right.data.section && left.data.count === right.data.count,
        row: (left, right) =>
          left.data.row.title === right.data.row.title &&
          left.data.row.top?.text === right.data.row.top?.text,
        empty: () => true,
      },
    }),
  );
  const unknownText =
    unknown.length === 0
      ? null
      : m(
          msg({
            context: "Zen overview: hosts whose sessions are not known yet",
          })`Not known yet: ${{ machines: unknown.map((id) => labels.get(id) ?? id).join(", ") }}`,
        );
  const bottom = Platform.OS === "android" ? insets.bottom + 88 : 24;
  // The native List owns its rows outside React.
  useEffect(() => {
    if (!index) return;
    const shown = zenTopicSections(topics, cursor, null);
    rows.replaceData([
      ...overview.limits.map((limit) => ({
        type: "limit" as const,
        key: `limit:${limit.environmentId}:${limit.key}`,
        data: { limit },
      })),
      ...(hostFilter.options.length < 2 && hostFilter.shown === null
        ? []
        : [{ type: "host" as const, key: "host", data: { hosts: hostFilter } }]),
      ...(unknownText === null
        ? []
        : [{ type: "notice" as const, key: "unknown", data: { text: unknownText } }]),
      ...shown.flatMap((section) => [
        {
          type: "section" as const,
          key: `section:${section.id}`,
          data: { section: section.id, count: section.rows.length },
        },
        ...section.rows.map((row) => ({
          type: "row" as const,
          key: row.key,
          data: {
            row,
            select: () => {
              zenReading.move({ ...zenReading.snapshot().cursor, key: row.key });
              setIndex(false);
            },
          },
        })),
      ]),
      ...(shown.length === 0 && unknown.length === 0
        ? [{ type: "empty" as const, key: "empty", data: NONE }]
        : []),
    ]);
  });

  return (
    <ZenRowActionsContext.Provider value={actions}>
      <SeenTrackerContext.Provider value={tracker}>
        <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
          <NavigationBar
            title={{
              text: index
                ? m(msg("Queue"))
                : m(msg({ context: "screen title, the Zen overview" })`Zen`),
            }}
            actions={{
              items: [
                ...(canStep
                  ? [
                      {
                        id: "previous",
                        title: m(msg({ context: "shows the previous pinned card" })`Previous`),
                        systemImage: "chevron.left",
                      },
                      { id: "next", title: m(msg("Next")), systemImage: "chevron.right" },
                    ]
                  : []),
                ...(index && canUndo
                  ? [{ id: "undo", title: m(msg("Undo")), systemImage: "arrow.uturn.backward" }]
                  : []),
                ...(index || current
                  ? [
                      {
                        id: "queue",
                        title: index ? m(msg("Back")) : m(msg("Queue")),
                        systemImage: index ? "xmark" : "list.bullet",
                      },
                    ]
                  : []),
              ],
              onSelect: (id) => {
                if (id === "queue") setIndex(!index);
                else if (id === "previous" || id === "next" || id === "undo") move(id);
              },
            }}
          />
          {index ? (
            <List
              dataSource={rows}
              renderers={renderers}
              estimatedItemSize={72}
              contentPadding={{ left: insets.left, right: insets.right, top: 4, bottom }}
              layout={{ flex: 1 }}
            />
          ) : !current ? (
            <View
              layout={{
                flex: 1,
                paddingLeft: insets.left + 24,
                paddingRight: insets.right + 24,
                paddingBottom: bottom,
                alignItems: "center",
                justifyContent: "center",
                gap: 18,
              }}
            >
              <Icon
                name={unknownText ? "wifi.slash" : canUndo ? "clock" : "checkmark.circle"}
                size={36}
                color={unknownText || canUndo ? theme.iconMuted : theme.done}
              />
              <Text fontSize={19} fontWeight="medium" textAlign="center" color={theme.foreground}>
                {unknownText ?? (canUndo ? m(msg("Later")) : m(msg("Nothing waits on you.")))}
              </Text>
              <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                <Button label={m(msg("Queue"))} onPress={() => setIndex(true)} />
                {canUndo ? (
                  <Button tone="text" label={m(msg("Undo"))} onPress={() => move("undo")} />
                ) : null}
              </View>
            </View>
          ) : (
            <View layout={{ flex: 1, paddingLeft: insets.left, paddingRight: insets.right }}>
              {unknownText === null ? null : <NoticeRow text={unknownText} />}
              <View ref={viewportRef} layout={{ flex: 1 }}>
                <ScrollPage key={current.key} safeArea={false} paddingTop={12} paddingBottom={24}>
                  <ZenRow row={current} />
                </ScrollPage>
              </View>
              {current.top?.tick !== "answered" || canUndo ? (
                <View
                  layout={{
                    flexDirection: "row",
                    flexWrap: "wrap",
                    alignItems: "center",
                    paddingLeft: 20,
                    paddingRight: 20,
                    paddingTop: 8,
                    paddingBottom: bottom,
                  }}
                >
                  {current.top?.tick !== "answered" ? (
                    <Button
                      icon="clock"
                      label={deferred ? m(msg("Resume")) : m(msg("Later"))}
                      onPress={() => move(deferred ? "resume" : "later")}
                    />
                  ) : null}
                  <View layout={{ flex: 1 }} />
                  {canUndo ? (
                    <Button tone="text" label={m(msg("Undo"))} onPress={() => move("undo")} />
                  ) : null}
                </View>
              ) : (
                <View layout={{ height: bottom }} />
              )}
            </View>
          )}
        </View>
      </SeenTrackerContext.Provider>
    </ZenRowActionsContext.Provider>
  );
}
