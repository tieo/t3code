import { useAtomValue } from "@effect/atom-react";
import { agendaMenu, suggestionsTitle } from "@t3tools/client-runtime/state/agenda";
import {
  agendaSectionLabelsV3,
  type AgendaRowViewV3,
  type AgendaSectionV3,
} from "@t3tools/client-runtime/state/agenda-v3";
import { AuthOrchestrationReadScope, type ScopedThreadRef } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { GestureRecognizerState, PanGestureRecognizer, Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { selectSplitDetail, useSplitRole } from "../../navigation/splitView.ts";
import type { DetailRoutes } from "../../routes.ts";
import { readEnvironmentScope } from "../../state/server.ts";
import { workspaceConnections } from "../../state/threadList.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";
import { useTheme } from "../../ui/theme.ts";
import { formatAge } from "../zen/zenPresentation.ts";
import { zenReading } from "../zen/zenReading.ts";
import {
  BlockedChipView,
  EtaText,
  KIND_ICON,
  ScopeSegments,
  ThreadChipView,
  TipBar,
  useTip,
} from "./AgendaParts.tsx";
import { CallRow, HeaderOrb, useAgendaOrb } from "./AgendaOrb.tsx";
import { agendaEtaDisplay, agendaSectionCounts, agendaTrackMarks } from "./agendaPresentation.ts";
import { firstVisibleKey, scrubIndex, trackPitch } from "./agendaGestures.ts";
import { useScreenSize } from "../thread/embedWidth.ts";
import { agendaUi } from "./agendaStore.ts";
import { PAGE, useAgendaList } from "./useAgenda.ts";
import { AgendaScan } from "./AgendaScan.tsx";
import { serverEnvironment } from "../../state/server.ts";

/** Opens a thread, or does nothing when its host does not let this client read it. */
export function useOpenThread() {
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const role = useSplitRole();
  return (target: {
    environmentId: AgendaRowViewV3["environmentId"];
    threadId: string;
    title: string;
  }) => {
    if (!readEnvironmentScope(target.environmentId, AuthOrchestrationReadScope)) return;
    selectSplitDetail<DetailRoutes, "Thread">(navigation, role, "Thread", {
      environmentId: target.environmentId,
      threadId: target.threadId as never,
      title: target.title,
      subtitle: "",
    });
  };
}

function RowView(props: {
  readonly row: AgendaRowViewV3;
  readonly project: string | null;
  readonly now: number;
  readonly raw: ReturnType<typeof useAgendaList>["raw"];
  readonly onOpen: () => void;
  readonly onTip: (text: string) => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const openThread = useOpenThread();
  const { row } = props;
  const age = formatAge(Math.max(0, Math.floor((props.now - Date.parse(row.at)) / 60000)), m);
  const request = row.kind === "request" ? row : null;
  const rawEta = request ? props.raw.get(row.key)?.etaState : undefined;
  const openRef = (target: { threadId: string | null; title: string | null }) => {
    if (target.threadId !== null)
      openThread({
        environmentId: row.environmentId,
        threadId: target.threadId,
        title: target.title ?? "",
      });
  };
  return (
    <View style={{ opacity: row.available ? 1 : 0.5 }}>
      <Pressable
        onPress={() => {
          if (row.available) props.onOpen();
        }}
        onLongPress={() => props.onTip(row.subject)}
        layout={{
          minHeight: 56,
          flexDirection: "row",
          alignItems: "flex-start",
          gap: 12,
          paddingVertical: 10,
        }}
      >
        <View layout={{ paddingTop: 2 }}>
          <Icon
            name={KIND_ICON[row.kind]}
            size={18}
            color={
              row.kind === "decide" || row.kind === "act"
                ? theme.warningForeground
                : theme.secondary
            }
          />
        </View>
        <View layout={{ flex: 1, gap: 2 }}>
          <Text fontSize={15} color={theme.foreground} numberOfLines={2}>
            {row.subject}
          </Text>
          <Text fontSize={12} color={theme.secondary} numberOfLines={1}>
            {[props.project, row.title, age].filter(Boolean).join(" · ")}
          </Text>
        </View>
      </Pressable>
      {request && (
        <View
          layout={{
            flexDirection: "row",
            flexWrap: "wrap",
            alignItems: "center",
            gap: 12,
            paddingLeft: 30,
          }}
        >
          {request.state === "in_progress" && (
            <EtaText
              eta={agendaEtaDisplay(rawEta)}
              {...(rawEta?.quote
                ? {
                    onPress: () =>
                      openRef({ threadId: rawEta.quote!.threadId, title: request.title }),
                  }
                : {})}
            />
          )}
          {request.state === "blocked" && (
            <BlockedChipView
              blockedOn={request.blockedOn}
              onPress={() => {
                const blocked = request.blockedOn;
                openRef({
                  threadId: blocked?.ref ?? blocked?.quote?.threadId ?? null,
                  title: blocked?.label ?? null,
                });
              }}
            />
          )}
          {!request.thread.startable && (
            <ThreadChipView
              chip={request.thread}
              onTip={props.onTip}
              onOpen={() =>
                openRef({ threadId: request.thread.threadId, title: request.thread.name })
              }
            />
          )}
        </View>
      )}
    </View>
  );
}

function SectionHead({ section }: { section: AgendaSectionV3 }) {
  const m = useMessages();
  const theme = useTheme();
  const { decisions, steps } = agendaSectionCounts(section);
  const count = (icon: string, n: number) =>
    n > 0 ? (
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
        <Icon name={icon} size={13} color={theme.secondary} />
        <Text fontSize={12} color={theme.secondary}>{`${n}`}</Text>
      </View>
    ) : null;
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        paddingTop: 14,
        paddingBottom: 4,
      }}
    >
      <Text fontSize={13} fontWeight="medium" color={theme.secondary}>
        {m(agendaSectionLabelsV3[section.id])}
      </Text>
      {section.id === "needs" ? (
        <>
          {count(KIND_ICON.decide, decisions)}
          {count(KIND_ICON.request, steps)}
        </>
      ) : (
        <Text fontSize={12} color={theme.secondary}>{`${section.total}`}</Text>
      )}
    </View>
  );
}

export function AgendaScreen() {
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const current = (useRoute().params as DetailRoutes["Agenda"]) ?? null;
  const insets = useSafeArea("bottom");
  const { tip, show } = useTip();
  const environments = useAtomValue(workspaceConnections.environmentsAtom);
  useSyncExternalStore(zenReading.subscribe, () => zenReading.snapshot().agendaHost);
  const menu = agendaMenu(m, zenReading, environments, () =>
    agendaUi.setQuery(agendaUi.get().query),
  );
  const { data, list, raw, order, scope, now, projectNames } = useAgendaList(
    current as ScopedThreadRef | null,
    menu.host,
  );
  const orb = useAgendaOrb();
  const [scanning, setScanning] = useState(false);
  const callHost = current?.environmentId ?? [...data.hosts.keys()][0] ?? null;
  const canScan = useAtomValue(serverEnvironment.agendaAssistantScanPermission(callHost));
  const open = (key: string) => navigation.push("AgendaItem", { key, current });
  const reviewKey = list.review.keys[0];
  const [offset, setOffset] = useState(0);
  const [scrubbed, setScrubbed] = useState<string | null>(null);
  const { height } = useScreenSize();
  const ticks = list.track.ticks;
  const flat = list.sections.flatMap((section) =>
    section.total > 0
      ? [
          { key: `head:${section.id}`, head: true },
          ...section.rows.map((row) => ({ key: row.key, head: false })),
        ]
      : [],
  );
  const marks = agendaTrackMarks(list.track, scrubbed ?? firstVisibleKey(flat, offset));
  const pitch = trackPitch(ticks.length, height - 260);
  // The finger rests on a tick first; the drag then moves from that tick.
  const anchorRef = useRef(0);
  const latestRef = useRef({ ticks, pitch, open });
  useEffect(() => {
    latestRef.current = { ticks, pitch, open };
  });
  const scrub = useMemo(() => {
    const pan = new PanGestureRecognizer();
    pan.minimumNumberOfTouches = 1;
    pan.maximumNumberOfTouches = 1;
    pan.onPan = (recognizer, view) => {
      const { ticks: keys, pitch: step, open: openItem } = latestRef.current;
      const index = scrubIndex(
        anchorRef.current,
        recognizer.translation(view).y,
        step,
        keys.length,
      );
      const key = index === null ? null : (keys[index] ?? null);
      switch (recognizer.state) {
        case GestureRecognizerState.Changed:
          setScrubbed(key);
          break;
        case GestureRecognizerState.Ended:
          setScrubbed(null);
          if (key !== null) openItem(key);
          break;
        case GestureRecognizerState.Cancelled:
        case GestureRecognizerState.Failed:
          setScrubbed(null);
          break;
      }
    };
    return [pan];
  }, []);
  const empty = order.length === 0;

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        title={{ text: m(msg("Agenda")), subtitle: menu.subtitle }}
        search={{ placeholder: m(msg("Search")), onChange: agendaUi.setQuery }}
        menu={{
          title: m(msg("More")),
          items: [
            {
              id: "suggestions",
              icon: "text.bubble",
              title: m(suggestionsTitle),
              onPress: () =>
                navigation.push("AgendaSuggestions", {
                  scope: scope === "all" ? "all" : "project",
                  current,
                  host: menu.host,
                }),
            },
            {
              id: "answered",
              icon: "checkmark.circle",
              title: m(msg("Answered")),
              disabled: callHost === null,
              onPress: () => {
                if (callHost !== null)
                  navigation.push("AgendaAnswered", { environmentId: callHost });
              },
            },
            {
              id: "scan",
              icon: "arrow.clockwise",
              title: m(msg("Scan sessions")),
              disabled: callHost === null || !canScan || scanning,
              onPress: () => setScanning(true),
            },
            ...menu.items,
          ],
        }}
      />
      {scanning && callHost !== null && (
        <AgendaScan environmentId={callHost} onClose={() => setScanning(false)} />
      )}
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 8 }}>
        <HeaderOrb
          host={current?.environmentId ?? [...data.hosts.keys()][0] ?? null}
          onTip={show}
        />
        <ScopeSegments
          current={current}
          selected={scope}
          iconOnly={false}
          onSelect={agendaUi.setScope}
          onTip={show}
        />
      </View>
      {list.backlog.shown && (
        <View layout={{ paddingHorizontal: 16, paddingVertical: 6 }}>
          <Text fontSize={13} color={theme.secondary}>
            {m(msg`${{ count: list.backlog.count }} messages not read yet`)}
          </Text>
        </View>
      )}
      <View layout={{ flex: 1, flexDirection: "row" }}>
        {marks.length > 0 && (
          <View
            gestureRecognizers={scrub}
            layout={{ width: 28, paddingVertical: 8, paddingLeft: 8 }}
          >
            {marks.map((mark) =>
              mark.kind === "tick" ? (
                <Pressable
                  key={mark.key}
                  onPress={() => open(mark.key)}
                  onPressStart={() => {
                    anchorRef.current = Math.max(0, ticks.indexOf(mark.key));
                  }}
                  layout={{ height: pitch, justifyContent: "center" }}
                >
                  <View
                    layout={{ height: 2, width: mark.lit ? 10 : 6 }}
                    style={{
                      background: mark.lit ? theme.warningForeground : theme.muted,
                      cornerRadius: 1,
                    }}
                  />
                </Pressable>
              ) : (
                <View
                  key={mark.section}
                  layout={{ height: pitch * 3, width: 6 }}
                  style={{ background: theme.subtleStrong, cornerRadius: 2 }}
                />
              ),
            )}
          </View>
        )}
        <View layout={{ flex: 1 }}>
          <ScrollPage
            paddingBottom={insets.bottom + 96}
            paddingHorizontal={12}
            onScroll={setOffset}
          >
            {data.unavailable.map(({ environmentId, host }) => (
              <Text key={environmentId} fontSize={13} color={theme.warningForeground}>
                {m(msg`Unavailable: ${{ host }}`)}
              </Text>
            ))}
            {empty && (
              <View layout={{ alignItems: "center", paddingTop: 64 }}>
                {data.known && menu.known ? (
                  <>
                    <Icon name="checkmark.circle" size={40} color={theme.muted} />
                    <Text color={theme.muted} layout={{ marginTop: 8 }}>
                      {m(msg("Nothing needs you"))}
                    </Text>
                  </>
                ) : (
                  <Text color={theme.secondary}>{m(msg("Unavailable"))}</Text>
                )}
              </View>
            )}
            {list.sections
              .filter((section) => section.total > 0)
              .map((section) => (
                <View key={section.id}>
                  <SectionHead section={section} />
                  {section.rows.map((row) => (
                    <RowView
                      key={row.key}
                      row={row}
                      raw={raw}
                      now={now}
                      project={
                        scope === "all" && row.projectId
                          ? (projectNames.get(JSON.stringify([row.environmentId, row.projectId])) ??
                            null)
                          : null
                      }
                      onTip={show}
                      onOpen={() => open(row.key)}
                    />
                  ))}
                  {section.more > 0 && (
                    <Pressable
                      onPress={() => agendaUi.loadMore(section.id, PAGE)}
                      layout={{ minHeight: 48, justifyContent: "center" }}
                    >
                      <Text fontSize={14} color={theme.primaryText}>
                        {m(msg`${{ count: section.more }} more`)}
                      </Text>
                    </Pressable>
                  )}
                </View>
              ))}
          </ScrollPage>
        </View>
      </View>
      {reviewKey !== undefined && (
        <View
          layout={{
            position: "absolute",
            right: 16,
            bottom: insets.bottom + (orb.kind === "idle" ? 16 : 104),
          }}
        >
          <Button
            label={m(msg`Review ${{ count: list.review.count }}`)}
            tone="primary"
            onPress={() => open(reviewKey)}
          />
        </View>
      )}
      <View layout={{ position: "absolute", left: 0, right: 0, bottom: 0 }}>
        <CallRow subject={null} onTip={show} />
      </View>
      <TipBar tip={tip} bottom={insets.bottom + 24} />
    </View>
  );
}
