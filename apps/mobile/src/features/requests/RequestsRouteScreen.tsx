import { LegendList } from "@legendapp/list/react-native";
import {
  canSee,
  entryHasNewResult,
  SEEN_VISIBLE_RATIO,
  undelivered,
  type ClientInfoItem,
} from "@t3tools/client-runtime/state/info-items";
import type { EnvironmentId, InfoItemId, ThreadId } from "@t3tools/contracts";
import { StackActions, useIsFocused, useNavigation } from "@react-navigation/native";
import { useGT } from "gt-react-native";
import { useEffect, useEffectEvent, useState } from "react";
import { View } from "react-native";

import { AppBar } from "../../components/ui/AppBar";
import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Chip } from "../../components/ui/Chip";
import { EmptyState } from "../../components/ui/EmptyState";
import { useAppActive } from "../../lib/appState";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { useThreadShells } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { RequestCard, type RequestEntry } from "./RequestCards";
import { StatusStrip } from "./StatusStrip";
import { useRequests } from "./useRequests";

type Filter = "all" | "needs" | "new";
type Section = "needs" | "open" | "results";

type Row =
  | {
      readonly kind: "section";
      readonly key: string;
      readonly section: Section;
      readonly count: number;
    }
  | { readonly kind: "card"; readonly key: string; readonly entry: RequestEntry };

const SECTION_ICONS: Record<Section, AppSymbolName> = {
  needs: "signpost.right",
  open: "tray",
  results: "flag",
};

// A card counts as on screen while half of it shows; its own dwell timer does the waiting.
const VIEWABILITY = { itemVisiblePercentThreshold: SEEN_VISIBLE_RATIO * 100 };

// Ids this client already reported, so each goes to the server once however often lists change.
const reportedDelivered = new Set<string>();
const reportedSeen = new Set<string>();

function groupByEnvironment(items: ReadonlyArray<ClientInfoItem>) {
  const groups = new Map<EnvironmentId, InfoItemId[]>();
  for (const item of items) {
    groups.set(item.environmentId, [...(groups.get(item.environmentId) ?? []), item.itemId]);
  }
  return groups;
}

export function RequestsRouteScreen() {
  const gt = useGT();
  const navigation = useNavigation();
  const { items, view, chips, unknownMachines, now } = useRequests();
  const shells = useThreadShells();
  const appActive = useAppActive();
  const focused = useIsFocused();
  const [filter, setFilter] = useState<Filter>("all");
  // Entries a "New results" view opened with stay while they are read, instead of leaving.
  const [keptNew, setKeptNew] = useState<ReadonlySet<string>>(new Set());
  const [visibleKeys, setVisibleKeys] = useState<ReadonlySet<string>>(new Set());
  const markDelivered = useAtomCommand(serverEnvironment.markInfoItemsDelivered, {
    label: "info items delivered",
  });
  const markSeen = useAtomCommand(serverEnvironment.markInfoItemsSeen, {
    label: "info items seen",
  });

  const pendingDelivery = undelivered(items).filter(
    (item) => !reportedDelivered.has(`${item.environmentId}\n${item.itemId}`),
  );
  const deliveryKey = pendingDelivery.map((item) => item.itemId).join("\n");
  const reportDelivered = useEffectEvent(() => {
    for (const [environmentId, itemIds] of groupByEnvironment(pendingDelivery)) {
      for (const itemId of itemIds) reportedDelivered.add(`${environmentId}\n${itemId}`);
      void markDelivered({ environmentId, input: { itemIds } }).then((result) => {
        // A failed report goes again with the next list instead of being lost.
        if (result._tag === "Failure") {
          for (const itemId of itemIds) reportedDelivered.delete(`${environmentId}\n${itemId}`);
        }
      });
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the server this device received the items
  useEffect(() => {
    if (deliveryKey !== "") reportDelivered();
  }, [deliveryKey]);

  const onSeen = (seen: ReadonlyArray<ClientInfoItem>) => {
    const fresh = seen.filter((item) => !reportedSeen.has(`${item.environmentId}\n${item.itemId}`));
    for (const [environmentId, itemIds] of groupByEnvironment(fresh)) {
      for (const itemId of itemIds) reportedSeen.add(`${environmentId}\n${itemId}`);
      void markSeen({ environmentId, input: { itemIds } }).then((result) => {
        if (result._tag === "Failure") {
          for (const itemId of itemIds) reportedSeen.delete(`${environmentId}\n${itemId}`);
        }
      });
    }
  };

  const titles = new Map(
    shells.map((shell) => [`${shell.environmentId}:${shell.id}`, shell.title]),
  );
  const threadTitle = (environmentId: EnvironmentId, threadId: ThreadId) =>
    titles.get(`${environmentId}:${threadId}`) ?? null;
  const openThread = (environmentId: EnvironmentId, threadId: ThreadId) =>
    navigation.dispatch(StackActions.push("Thread", { environmentId, threadId }));

  const all = [...view.needs, ...view.open, ...view.results];
  const selectFilter = (next: Filter) => {
    setFilter(next);
    setKeptNew(new Set(all.filter(entryHasNewResult).map((entry) => entry.key)));
  };
  const shown = (entry: RequestEntry) =>
    filter === "all" || (filter === "new" && (entryHasNewResult(entry) || keptNew.has(entry.key)));
  const sections: ReadonlyArray<readonly [Section, ReadonlyArray<RequestEntry>]> = [
    ["needs", filter === "new" ? view.needs.filter(shown) : view.needs],
    ["open", filter === "needs" ? [] : view.open.filter(shown)],
    ["results", filter === "needs" ? [] : view.results.filter(shown)],
  ];
  const rows: Row[] = sections.flatMap(([section, entries]): Row[] =>
    entries.length === 0
      ? []
      : [
          { kind: "section", key: `section:${section}`, section, count: entries.length },
          ...entries.map((entry): Row => ({ kind: "card", key: entry.key, entry })),
        ],
  );
  const reading = canSee({ visible: appActive, focused });
  const sectionTitle = {
    needs: gt({ context: "section of requests waiting on the user" })`Needs you`,
    open: gt({ context: "section of open requests" })`Open`,
    results: gt({ context: "section of results about no open request" })`New results`,
  };

  const header = (
    <View className="gap-1 pb-2">
      {unknownMachines.length === 0 ? null : (
        <View className="flex-row items-center gap-2 px-4 pt-2">
          <SymbolView name="wifi.slash" size={14} tintColorClassName="accent-icon-muted" />
          <Text textRole="caption" className="flex-1 text-foreground-muted">
            {gt`Not known yet: ${{ machines: unknownMachines.join(", ") }}`}
          </Text>
        </View>
      )}
      <StatusStrip
        chips={chips}
        now={now}
        onOpen={(chip) =>
          navigation.dispatch(
            StackActions.push("RequestStatus", {
              environmentId: chip.environmentId,
              key: chip.key,
            }),
          )
        }
      />
      <View className="flex-row flex-wrap gap-2 px-4">
        <Chip
          label={gt`All ${{ count: all.length }}`}
          selected={filter === "all"}
          onPress={() => selectFilter("all")}
        />
        <Chip
          icon="signpost.right"
          label={gt`Needs you ${{ count: view.needs.length }}`}
          selected={filter === "needs"}
          onPress={() => selectFilter("needs")}
        />
        <Chip
          icon="flag"
          label={gt`New results ${{ count: view.newResults }}`}
          selected={filter === "new"}
          onPress={() => selectFilter("new")}
        />
      </View>
    </View>
  );

  return (
    <View collapsable={false} className="flex-1 bg-screen">
      <AppBar title={gt`Requests`} onBack={() => navigation.goBack()} />
      <LegendList
        renderScrollComponent={NativeScrollView}
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={{ paddingBottom: 32 }}
        data={rows}
        extraData={`${reading}:${[...visibleKeys].join()}`}
        estimatedItemSize={140}
        getItemType={(row) => row.kind}
        keyExtractor={(row) => row.key}
        ListHeaderComponent={header}
        ListEmptyComponent={
          <EmptyState
            variant="plain"
            title={filter === "all" ? gt`Nothing open` : gt`Nothing here`}
            detail={gt`Requests you make and what agents tell you about them show up here.`}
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
        renderItem={({ item: row }) =>
          row.kind === "section" ? (
            <View className="flex-row items-center gap-2 px-4 pb-2 pt-4">
              <SymbolView
                name={SECTION_ICONS[row.section]}
                size={14}
                tintColorClassName="accent-icon-muted"
              />
              <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
                {sectionTitle[row.section]}
              </Text>
              <Text textRole="caption" className="text-foreground-muted">
                {row.count}
              </Text>
            </View>
          ) : (
            <View className="px-4 pb-3">
              <RequestCard
                entry={row.entry}
                threadTitle={threadTitle}
                onOpenThread={openThread}
                dwelling={reading && visibleKeys.has(row.key)}
                onSeen={onSeen}
              />
            </View>
          )
        }
        showsVerticalScrollIndicator={false}
      />
    </View>
  );
}
