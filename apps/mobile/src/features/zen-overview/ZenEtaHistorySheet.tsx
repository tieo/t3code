import { formatEta } from "@t3tools/client-runtime/state/info-items";
import {
  zenEtaHistory,
  type ZenEtaHistoryEntry,
  type ZenRowItem,
} from "@t3tools/client-runtime/state/zen-overview";
import { useNavigation, StackActions, type StaticScreenProps } from "@react-navigation/native";
import { useGT } from "gt-react-native";
import { ScrollView, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { useSheetContentBottomInset } from "../../components/ui/useBarInset";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { cn } from "../../lib/cn";
import { EtaCell, useCompactAge } from "./ZenOverviewRow";
import { useZenOverview } from "./useZenOverview";

export type ZenEtaHistoryParams = {
  readonly environmentId: string;
  readonly threadId: string;
};

function historyOf(item: ZenRowItem, now: number): ReadonlyArray<ZenEtaHistoryEntry> {
  if (item.infoItem !== undefined) return zenEtaHistory(item.infoItem, now);
  return zenEtaHistory(
    {
      text: item.progress ?? item.text,
      createdAt: item.at,
      ...(item.eta === undefined ? {} : { eta: item.eta }),
      etaKind: "estimate",
    },
    now,
  );
}

/** Where each eta sat on a line from the first statement to now: met, missed or still open. */
function EtaAxis(props: {
  readonly entries: ReadonlyArray<ZenEtaHistoryEntry>;
  readonly now: number;
}) {
  const locale = useFormattingLocale();
  const points = props.entries.flatMap((entry) => [
    Date.parse(entry.at),
    ...(entry.eta === null ? [] : [Date.parse(entry.eta)]),
  ]);
  const start = Math.min(...points, props.now);
  const end = Math.max(...points, props.now);
  const span = Math.max(end - start, 60_000);
  const x = (at: number) => `${((at - start) / span) * 100}%` as const;
  const current = props.entries[0];
  const lateFrom =
    current?.outcome === "missed" && current.eta !== null ? Date.parse(current.eta) : null;
  const time = (at: number) =>
    formatEta({ eta: new Date(at).toISOString(), etaKind: "known", now: props.now, locale });
  return (
    <View className="mx-3 mb-3 mt-5 h-10">
      <View className="absolute inset-x-0 top-[19px] h-0.5 rounded-full bg-border" />
      {lateFrom === null ? null : (
        <View
          className="absolute top-[19px] h-0.5 rounded-full bg-warning-foreground"
          style={{ left: x(lateFrom), width: `${((props.now - lateFrom) / span) * 100}%` }}
        />
      )}
      {props.entries.map((entry) =>
        entry.eta === null ? null : (
          <View
            key={`${entry.at}:${entry.eta}`}
            className={cn(
              "absolute top-[15px] -ml-[5px] size-2.5 rounded-full border-2",
              entry.outcome === "met"
                ? "border-adaptive-emerald-600-400 bg-adaptive-emerald-600-400"
                : entry.outcome === "missed"
                  ? "border-warning-foreground bg-screen"
                  : "border-icon-muted bg-screen",
            )}
            style={{ left: x(Date.parse(entry.eta)) }}
          />
        ),
      )}
      <View
        className="absolute top-[10px] -ml-px h-5 w-0.5 rounded-full bg-foreground"
        style={{ left: x(props.now) }}
      />
      <Text
        textRole="caption"
        className="absolute -top-4 font-t3-bold tabular-nums text-foreground"
        style={{ left: x(props.now), transform: [{ translateX: -16 }] }}
      >
        {time(props.now)}
      </Text>
      <Text textRole="caption" className="absolute left-0 top-6 tabular-nums text-foreground-muted">
        {time(start)}
      </Text>
    </View>
  );
}

/** A session's eta history: what it said, when, and whether each estimate held. */
export function ZenEtaHistorySheet({ route }: StaticScreenProps<ZenEtaHistoryParams>) {
  const navigation = useNavigation();
  const gt = useGT();
  const locale = useFormattingLocale();
  const age = useCompactAge();
  const bottomInset = useSheetContentBottomInset();
  const { overview, now } = useZenOverview();
  const row = overview.sections
    .flatMap((section) => section.rows)
    .find(
      (candidate) =>
        candidate.thread.environmentId === route.params.environmentId &&
        candidate.thread.threadId === route.params.threadId,
    );
  const item = row?.items.find((candidate) => candidate.eta !== undefined);
  const entries = item === undefined ? [] : historyOf(item, now);
  const close = () => navigation.goBack();
  const time = (at: string) => formatEta({ eta: at, etaKind: "known", now, locale });
  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <SheetHeader
        title={row?.title ?? gt({ context: "sheet title, a session's etas" })`Etas`}
        onClose={close}
      />
      <ScreenContent>
        <ScrollView
          nestedScrollEnabled
          className="flex-1"
          contentInsetAdjustmentBehavior="automatic"
          contentContainerClassName="gap-2 px-4 pt-2"
          contentContainerStyle={{ paddingBottom: bottomInset }}
        >
          {item === undefined ? (
            // The session's eta ended or the row left; the sheet says so instead of going blank.
            <Text textRole="footnote" className="text-foreground-muted">
              {gt`This session has no eta now.`}
            </Text>
          ) : (
            <>
              <View className="flex-row">
                <EtaCell item={item} now={now} />
              </View>
              <EtaAxis entries={entries} now={now} />
              {entries.map((entry, index) => (
                <View
                  key={`${entry.at}:${entry.text}`}
                  className={cn(
                    "flex-row items-start gap-2.5 py-2",
                    index > 0 && "border-t border-border",
                  )}
                >
                  <Text textRole="label" className="w-11 pt-0.5 tabular-nums text-foreground-muted">
                    {time(entry.at)}
                  </Text>
                  <Text
                    textRole="footnote"
                    className={cn(
                      "flex-1",
                      index === 0 ? "text-foreground" : "text-foreground-muted",
                    )}
                  >
                    {entry.text}
                  </Text>
                  {entry.eta === null ? null : (
                    <View className="items-end gap-0.5 pt-0.5">
                      <View className="flex-row items-center gap-1">
                        <SymbolView name="clock" size={12} tintColorClassName="accent-icon-muted" />
                        <Text textRole="label" className="tabular-nums text-foreground-muted">
                          {formatEta({
                            eta: entry.eta,
                            etaKind: entry.etaKind ?? "estimate",
                            now,
                            locale,
                          })}
                        </Text>
                      </View>
                      {entry.outcome === "met" ? (
                        <View className="flex-row items-center gap-1">
                          <SymbolView
                            name="checkmark"
                            size={12}
                            tintColorClassName="accent-adaptive-emerald-600-400"
                          />
                          <Text textRole="label" className="text-adaptive-emerald-600-400">
                            {gt({ context: "an eta that held" })`met`}
                          </Text>
                        </View>
                      ) : entry.outcome === "missed" ? (
                        <View className="flex-row items-center gap-1">
                          <SymbolView
                            name="clock.badge.exclamationmark"
                            size={12}
                            tintColorClassName="accent-warning-foreground"
                          />
                          <Text textRole="label" className="tabular-nums text-warning-foreground">
                            {`+${age(entry.lateMinutes ?? 0)}`}
                          </Text>
                        </View>
                      ) : null}
                    </View>
                  )}
                </View>
              ))}
            </>
          )}
          {row === undefined ? null : (
            <Button
              tone="secondary"
              fullWidth
              icon="arrow.up.right"
              label={gt`Open the session`}
              onPress={() =>
                navigation.dispatch(
                  StackActions.replace("Thread", {
                    environmentId: row.thread.environmentId,
                    threadId: row.thread.threadId,
                  }),
                )
              }
            />
          )}
        </ScrollView>
      </ScreenContent>
    </View>
  );
}
