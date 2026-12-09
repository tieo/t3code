import { useAtomValue } from "@effect/atom-react";
import {
  type ZenEtaHistoryEntry,
  zenEtaHistory,
  type ZenOverviewRow,
  type ZenRowItem,
} from "@t3tools/client-runtime/state/zen-overview";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useLocale, useMessages } from "../../i18n/messages.ts";
import { useSecondClock } from "../../lib/useSecondClock.ts";
import type { DetailRoutes } from "../../routes.ts";
import { projectAtomOrNone } from "../../state/threads.ts";
import { appearanceTypographyAtom } from "../../ui/fonts.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ProjectFavicon } from "../../ui/ProjectFavicon.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { formatAge, formatAt } from "./zenPresentation.ts";
import { zenOverviewAtom } from "./zenState.ts";

/** The eta history of a status, or of an owed request's single eta, which keeps no earlier ones. */
function historyOf(item: ZenRowItem, now: number): ReadonlyArray<ZenEtaHistoryEntry> {
  if (item.infoItem !== undefined) return zenEtaHistory(item.infoItem, now);
  const open = item.openItem;
  if (open === undefined) return [];
  return zenEtaHistory(
    {
      text: open.lastNote ?? open.text,
      createdAt: open.lastProgressAt ?? open.createdAt,
      ...(open.waitUntil === null ? {} : { eta: open.waitUntil, etaKind: "estimate" as const }),
    },
    now,
  );
}

/** Each stated eta as a dot on one time line (met filled, missed ringed), with now as a mark. */
function EtaAxis(props: {
  readonly history: ReadonlyArray<ZenEtaHistoryEntry>;
  readonly now: number;
}) {
  const theme = useTheme();
  const locale = useLocale();
  const typography = useAtomValue(appearanceTypographyAtom);
  const etas = props.history.flatMap((entry) =>
    entry.eta === null ? [] : [{ entry, at: Date.parse(entry.eta) }],
  );
  if (etas.length === 0) return null;
  const times = [
    props.now,
    ...etas.map((eta) => eta.at),
    ...props.history.map((entry) => Date.parse(entry.at)),
  ];
  const start = Math.min(...times);
  const end = Math.max(...times);
  const span = Math.max(end - start, 60_000);
  const x = (at: number) => `${((at - start) / span) * 100}%` as const;
  const current = props.history[0];
  const lateFrom =
    current?.eta != null && current.outcome === "missed" ? Date.parse(current.eta) : null;
  const mono = typography.monoFont === undefined ? {} : { font: typography.monoFont };
  return (
    <View layout={{ height: 52, marginLeft: 12, marginRight: 12, marginTop: 4, marginBottom: 8 }}>
      <View
        layout={{ position: "absolute", left: 0, right: 0, top: 22, height: 2 }}
        style={{ background: theme.border }}
      />
      {lateFrom === null ? null : (
        <View
          layout={{
            position: "absolute",
            left: x(lateFrom),
            width: `${((props.now - lateFrom) / span) * 100}%`,
            top: 22,
            height: 2,
          }}
          style={{ background: theme.warning }}
        />
      )}
      {etas.map(({ entry, at }) => (
        <View
          key={`${entry.at}:${entry.eta}`}
          layout={{
            position: "absolute",
            left: x(at),
            top: 17,
            width: 12,
            height: 12,
            marginLeft: -6,
            borderWidth: 2,
          }}
          style={{
            cornerRadius: 6,
            borderColor:
              entry.outcome === "met"
                ? theme.done
                : entry.outcome === "missed"
                  ? theme.warning
                  : theme.muted,
            background: entry.outcome === "met" ? theme.done : theme.sheet,
          }}
        />
      ))}
      <View
        layout={{
          position: "absolute",
          left: x(props.now),
          top: 10,
          width: 2,
          height: 26,
          marginLeft: -1,
        }}
        style={{ background: theme.foreground, cornerRadius: 1 }}
      />
      <Text
        fontSize={11}
        color={theme.secondary}
        layout={{ position: "absolute", left: 0, top: 36 }}
        {...mono}
      >
        {formatAt(new Date(start).toISOString(), props.now, locale)}
      </Text>
      <Text
        fontSize={11}
        fontWeight="bold"
        color={theme.foreground}
        layout={{ position: "absolute", right: 0, top: 0 }}
        {...mono}
      >
        {formatAt(new Date(props.now).toISOString(), props.now, locale)}
      </Text>
    </View>
  );
}

function HistoryRow(props: {
  readonly entry: ZenEtaHistoryEntry;
  readonly current: boolean;
  readonly now: number;
}) {
  const theme = useTheme();
  const m = useMessages();
  const locale = useLocale();
  const { entry } = props;
  const eta =
    entry.eta === null
      ? null
      : `${entry.etaKind === "estimate" ? "~" : ""}${formatAt(entry.eta, props.now, locale)}`;
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "flex-start",
        gap: 10,
        paddingTop: 9,
        paddingBottom: 9,
      }}
    >
      <Text fontSize={12} color={theme.secondary} layout={{ width: 48 }}>
        {formatAt(entry.at, props.now, locale)}
      </Text>
      <Text
        fontSize={14}
        color={props.current ? theme.foreground : theme.secondary}
        numberOfLines={0}
        layout={{ flex: 1 }}
      >
        {entry.text}
      </Text>
      {eta === null ? null : (
        <View layout={{ alignItems: "flex-end", gap: 2 }}>
          <View layout={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
            <Icon name="clock" size={12} color={theme.iconMuted} />
            <Text fontSize={12} color={theme.muted}>
              {eta}
            </Text>
          </View>
          {entry.outcome === "met" ? (
            <View layout={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
              <Icon name="checkmark" size={12} color={theme.done} />
              <Text fontSize={12} color={theme.done}>
                {m(msg({ context: "eta history: the eta was kept" })`met`)}
              </Text>
            </View>
          ) : entry.outcome === "missed" ? (
            <View layout={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
              <Icon name="clock.badge.exclamationmark" size={12} color={theme.warningForeground} />
              <Text fontSize={12} color={theme.warningForeground}>
                {m(
                  msg({ context: "eta history: how late the eta was, very short" })`+${{
                    late: formatAge(entry.lateMinutes ?? 0, m),
                  }}`,
                )}
              </Text>
            </View>
          ) : null}
        </View>
      )}
    </View>
  );
}

/** Z5/Z6: how a session's eta moved, each earlier one and whether it was kept. */
export function ZenEtaHistorySheet() {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const params = useRoute().params as DetailRoutes["ZenEtaHistory"];
  const now = useSecondClock(true, (ms) => Math.floor(ms / 60_000) * 60_000);
  const overview = useAtomValue(zenOverviewAtom);
  const row: ZenOverviewRow | undefined = overview.sections
    .flatMap((section) => section.rows)
    .find(
      (candidate) =>
        candidate.thread.environmentId === params.environmentId &&
        candidate.thread.threadId === params.threadId,
    );
  const item = row?.items.find((candidate) => candidate.key === params.itemKey);
  const project = useAtomValue(projectAtomOrNone(params.environmentId, row?.projectId));
  if (row === undefined || item === undefined) {
    return (
      <View
        layout={{ flex: 1, alignItems: "center", paddingTop: 32 }}
        style={{ background: theme.sheet }}
      >
        <Text fontSize={15} color={theme.secondary}>
          {m(msg("This state has ended."))}
        </Text>
      </View>
    );
  }
  const history = historyOf(item, now);
  const title = row.title || m(msg("Untitled thread"));
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.sheet }}>
      <ScrollPage paddingTop={16} paddingBottom={24} paddingHorizontal={20} gap={8}>
        <Pressable
          key="header"
          onPress={() =>
            navigation.replace("Thread", {
              environmentId: params.environmentId,
              threadId: params.threadId,
              title,
              subtitle: "",
            })
          }
          layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}
        >
          {project === null ? null : (
            <ProjectFavicon
              environmentId={params.environmentId}
              projectTitle={project.title}
              workspaceRoot={project.workspaceRoot}
              faviconPath={project.faviconPath}
              projectIcon={project.projectIcon}
              size={18}
            />
          )}
          <Text
            fontSize={17}
            fontWeight="bold"
            color={theme.foreground}
            numberOfLines={1}
            layout={{ flexShrink: 1 }}
          >
            {title}
          </Text>
          <Icon name="chevron.right" size={12} color={theme.iconMuted} />
        </Pressable>
        <EtaAxis key="axis" history={history} now={now} />
        <View key="list">
          {history.map((entry, index) => (
            <HistoryRow
              key={`${entry.at}:${entry.text}`}
              entry={entry}
              current={index === 0}
              now={now}
            />
          ))}
        </View>
      </ScrollPage>
    </View>
  );
}
