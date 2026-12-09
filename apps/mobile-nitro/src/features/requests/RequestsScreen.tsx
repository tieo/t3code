import { useAtomValue } from "@effect/atom-react";
import {
  type ClientInfoItem,
  deriveStatusChips,
  entryHasNewResult,
  type RequestsEntry,
  requestsView,
  type StatusChip,
} from "@t3tools/client-runtime/state/info-items";
import type { ZenOpenItem } from "@t3tools/client-runtime/state/zen-queue";
import { msg } from "gt-i18n";
import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { Platform } from "nitro-ui-core";
import {
  createListDataSource,
  List,
  type ListRenderers,
  Text,
  View,
  type ViewRef,
} from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useIsFocused } from "../../lib/screenState.ts";
import { useSecondClock } from "../../lib/useSecondClock.ts";
import { useIsSplitExpanded, useSplitRole } from "../../navigation/splitView.ts";
import { currentAppState, onAppStateChange } from "../../platform/deviceSignals.ts";
import { ListMessage } from "../forge/ForgeUI.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";
import { SegmentedControl } from "../../ui/SegmentedControl.tsx";
import { useTheme } from "../../ui/theme.ts";
import { ItemCard, RequestCard } from "./RequestCards.tsx";
import { infoItemsAtom, machineLabelsAtom, openItemsAtom } from "./requestsState.ts";
import { SeenTracker, SeenTrackerContext } from "./seenTracker.ts";
import { StatusStrip } from "./StatusStrip.tsx";

type Filter = "all" | "needs" | "results";
type Section = "needs" | "open" | "results";
type Entry = RequestsEntry<ZenOpenItem>;

type Rows = {
  strip: Record<string, never>;
  filters: Record<string, never>;
  section: { readonly section: Section; readonly count: number };
  entry: { readonly entry: Entry; readonly version: string };
  notice: { readonly text: string };
  empty: Record<string, never>;
};

const SECTION_ICON: Record<Section, string> = {
  needs: "signpost.right",
  open: "ellipsis.circle",
  results: "flag",
};

const itemVersion = (item: ClientInfoItem | null) =>
  item === null ? "" : `${item.itemId}:${item.state}:${item.answer ?? ""}`;

/** What a card shows, so the native list redraws a cell only when it changed. */
function entryVersion(entry: Entry): string {
  if (entry.kind === "item") return itemVersion(entry.item);
  const { request, info } = entry;
  return [
    request.text,
    request.lastProgressAt ?? "",
    request.lastNote ?? "",
    itemVersion(info.result),
    ...info.needs.map(itemVersion),
    info.turnEnded?.endedAt ?? "",
  ].join("\n");
}

const ScreenContext = createContext<{
  readonly chips: ReadonlyArray<StatusChip>;
  readonly now: number;
  readonly filter: Filter;
  readonly counts: { readonly all: number; readonly needs: number; readonly results: number };
  readonly setFilter: (filter: Filter) => void;
}>({
  chips: [],
  now: 0,
  filter: "all",
  counts: { all: 0, needs: 0, results: 0 },
  setFilter: () => {},
});

function StripRow() {
  const { chips, now } = useContext(ScreenContext);
  return <StatusStrip chips={chips} now={now} />;
}

function FiltersRow() {
  const m = useMessages();
  const { filter, counts, setFilter } = useContext(ScreenContext);
  return (
    <View layout={{ paddingLeft: 16, paddingRight: 16, paddingBottom: 6 }}>
      <SegmentedControl<Filter>
        compact
        selected={filter}
        onSelect={setFilter}
        options={[
          {
            value: "all",
            label: m(msg({ context: "requests filter, every card" })`All ${{ count: counts.all }}`),
          },
          {
            value: "needs",
            label: m(
              msg({
                context: "requests filter, cards waiting on the user",
              })`Needs you ${{ count: counts.needs }}`,
            ),
          },
          {
            value: "results",
            label: m(
              msg({
                context: "requests filter, results not read yet",
              })`New results ${{ count: counts.results }}`,
            ),
          },
        ]}
      />
    </View>
  );
}

function SectionRow(props: { readonly section: Section; readonly count: number }) {
  const theme = useTheme();
  const m = useMessages();
  const title =
    props.section === "needs"
      ? m(msg({ context: "requests section, cards waiting on the user" })`Needs you`)
      : props.section === "open"
        ? m(msg({ context: "requests section, the user's open requests" })`Open`)
        : m(msg({ context: "requests section, results about no open request" })`New results`);
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingLeft: 20,
        paddingRight: 20,
        paddingTop: 10,
        paddingBottom: 6,
      }}
    >
      <Icon name={SECTION_ICON[props.section]} size={13} color={theme.iconMuted} />
      <Text fontSize={13} color={theme.muted}>
        {title}
      </Text>
      <Text fontSize={13} color={theme.secondary}>
        {String(props.count)}
      </Text>
    </View>
  );
}

function EntryRow(props: { readonly entry: Entry }) {
  const { entry } = props;
  return (
    <View layout={{ paddingLeft: 16, paddingRight: 16, paddingBottom: 8 }}>
      {entry.kind === "request" ? (
        <RequestCard key={entry.key} entry={entry} />
      ) : (
        <ItemCard key={entry.key} item={entry.item} />
      )}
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
        paddingBottom: 8,
      }}
    >
      <Icon name="wifi.slash" size={13} color={theme.iconMuted} />
      <Text fontSize={13} color={theme.secondary} numberOfLines={2} layout={{ flex: 1 }}>
        {props.text}
      </Text>
    </View>
  );
}

function EmptyRow() {
  const m = useMessages();
  const { filter } = useContext(ScreenContext);
  return (
    <ListMessage
      icon="tray"
      title={
        filter === "needs"
          ? m(msg("Nothing needs you"))
          : filter === "results"
            ? m(msg("No new results"))
            : m(msg("No open requests"))
      }
    />
  );
}

const renderers: ListRenderers<Rows> = {
  strip: () => <StripRow />,
  filters: () => <FiltersRow />,
  section: ({ item }) => <SectionRow section={item.data.section} count={item.data.count} />,
  entry: ({ item }) => <EntryRow entry={item.data.entry} />,
  notice: ({ item }) => <NoticeRow text={item.data.text} />,
  empty: () => <EmptyRow />,
};

const NONE = {} as Record<string, never>;
const subscribeAppState = (onChange: () => void) => onAppStateChange(onChange);
const appActive = () => currentAppState() === "active";

/**
 * B1/B6: what the user asked for and what agents told them about it. Status slots on top, then
 * what needs the user, the open requests with their landed results, and results about none.
 */
export function RequestsScreen() {
  const theme = useTheme();
  const m = useMessages();
  const insets = useSafeArea("left", "right", "bottom");
  const info = useAtomValue(infoItemsAtom);
  const open = useAtomValue(openItemsAtom);
  const labels = useAtomValue(machineLabelsAtom);
  const focused = useIsFocused();
  const active = useSyncExternalStore(subscribeAppState, appActive);
  // Overdue slots turn on the clock; half a minute is close enough for a state that slipped.
  const now = useSecondClock(true, (ms) => Math.floor(ms / 30_000) * 30_000);
  const [filter, setFilter] = useState<Filter>("all");

  const view = requestsView({ openItems: open.items, items: info.items, turnEnds: info.turnEnds });
  const chips = deriveStatusChips(info.items, now);
  const counts = {
    all: view.needs.length + view.open.length + view.results.length,
    needs: view.needs.length,
    results: view.newResults,
  };
  const unknown = [...new Set([...info.unknown, ...open.unknown])];
  const sections: ReadonlyArray<readonly [Section, ReadonlyArray<Entry>]> =
    filter === "needs"
      ? [["needs", view.needs]]
      : filter === "results"
        ? [
            ["needs", view.needs.filter(entryHasNewResult)],
            ["open", view.open.filter(entryHasNewResult)],
            ["results", view.results.filter(entryHasNewResult)],
          ]
        : [
            ["needs", view.needs],
            ["open", view.open],
            ["results", view.results],
          ];
  const shown = sections.filter(([, entries]) => entries.length > 0);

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
        strip: () => true,
        filters: () => true,
        section: (left, right) =>
          left.data.section === right.data.section && left.data.count === right.data.count,
        entry: (left, right) => left.data.version === right.data.version,
        notice: (left, right) => left.data.text === right.data.text,
        empty: () => true,
      },
    }),
  );
  const unknownText =
    unknown.length === 0
      ? null
      : m(
          msg`Not loaded yet: ${{ machines: unknown.map((id) => labels.get(id) ?? id).join(", ") }}`,
        );
  // The native List owns its rows outside React.
  useEffect(() => {
    rows.replaceData([
      ...(chips.length > 0 ? [{ type: "strip" as const, key: "strip", data: NONE }] : []),
      { type: "filters" as const, key: "filters", data: NONE },
      ...(unknownText === null
        ? []
        : [{ type: "notice" as const, key: "unknown", data: { text: unknownText } }]),
      ...shown.flatMap(([section, entries]) => [
        {
          type: "section" as const,
          key: `section:${section}`,
          data: { section, count: entries.length },
        },
        ...entries.map((entry) => ({
          type: "entry" as const,
          key: entry.key,
          data: { entry, version: entryVersion(entry) },
        })),
      ]),
      ...(shown.length === 0 && unknown.length === 0
        ? [{ type: "empty" as const, key: "empty", data: NONE }]
        : []),
    ]);
  });

  const splitRole = useSplitRole();
  const splitExpanded = useIsSplitExpanded();
  const inSidebar = splitRole === "sidebar" && splitExpanded;
  return (
    <ScreenContext.Provider value={{ chips, now, filter, counts, setFilter }}>
      <SeenTrackerContext.Provider value={tracker}>
        <View layout={{ flex: 1 }} style={{ background: inSidebar ? theme.drawer : theme.screen }}>
          <NavigationBar
            title={{ text: m(msg({ context: "screen title, the user's requests" })`Requests`) }}
          />
          <View ref={viewportRef} layout={{ flex: 1 }}>
            <List
              dataSource={rows}
              renderers={renderers}
              estimatedItemSize={120}
              contentPadding={{
                left: insets.left,
                right: insets.right,
                top: 4,
                bottom: Platform.OS === "android" ? insets.bottom + 88 : 16,
              }}
              layout={{ flex: 1 }}
            />
          </View>
        </View>
      </SeenTrackerContext.Provider>
    </ScreenContext.Provider>
  );
}
