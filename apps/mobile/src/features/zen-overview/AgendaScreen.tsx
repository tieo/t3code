import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { useFormattingLocale as useLocale } from "../../i18n/formattingLocale";
import { LapsedSecretControls, ZenRowControls } from "./ZenRowControls";
import type { ZenRowItem } from "@t3tools/client-runtime/state/zen-overview";
import { useAtomValue } from "@effect/atom-react";
import { LegendList } from "@legendapp/list/react-native";
import {
  StackActions,
  type StaticScreenProps,
  useNavigation,
  useNavigationState,
  useRoute,
} from "@react-navigation/native";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  agendaSecret,
  agendaDetail,
  candidateSessions,
  suggestionFeeds,
  suggestionControls,
  suggestionsTitle,
  type AgendaSuggestionsParams,
  reviewQueue,
  reviewStep,
  agendaVisualIndex,
  agendaSubmission,
  createAgendaControls,
  type AgendaRow,
  agendaLabels,
  agendaMenu,
  agendaSwitch,
  agendaScopes,
  agendaHosts,
  filterAgenda,
  agendaSection,
  agendaSections,
  agendaView,
  createAgendaAtom,
  type AgendaReviewParams,
} from "@t3tools/client-runtime/state/agenda";
import {
  isWebUrl,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { Fragment, useSyncExternalStore, useState, useRef, useEffect, useContext } from "react";
import { View, Pressable } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { m } from "../../i18n/messages";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { useNowMinuteMs } from "../../lib/clock";
import { useHardwareBack } from "../../lib/backHandler";
import { useProjects, useVisibleThreadShells } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope, environmentSession } from "../../state/session";
import { startOpeningEnvironmentThread } from "../../state/threads";
import { workspaceConnections } from "../../state/workspace";
import { Tick, ZEN_TYPE_ICONS, useCompactAge, useTypeLabel } from "./ZenOverviewRow";
import { useZenColors } from "./ZenStyle";

import { zenReading } from "./zenReading";
import { useEnvironmentScope } from "../../state/session";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { RegistryContext } from "@effect/atom-react";
import { ComposerEditor, type ComposerEditorHandle } from "../../native/T3ComposerEditor";
import { ScrollView } from "react-native";
import { ThreadHtmlRender } from "../threads/HtmlRenderWebView";
import { useWindowDimensions } from "react-native";
const controls = createAgendaControls(serverEnvironment, zenReading);
const agendaAtom = createAgendaAtom(
  workspaceConnections.environmentsAtom,
  serverEnvironment,
  environmentSession,
);
export function AgendaScreen() {
  const typeLabel = useTypeLabel();
  const gt = useGT(),
    colors = useZenColors(),
    age = useCompactAge();
  const navigation = useNavigation();
  const previous = useNavigationState((state) => state.routes[state.index - 1]);
  const params = previous?.name === "Thread" ? previous.params : undefined;
  const current =
    params &&
    "threadId" in params &&
    "environmentId" in params &&
    typeof params.environmentId === "string" &&
    typeof params.threadId === "string"
      ? scopeThreadRef(EnvironmentId.make(params.environmentId), ThreadId.make(params.threadId))
      : null;
  const locale = useLocale();
  const data = useAtomValue(agendaAtom);
  const [selected, setSelected] = useState<"project" | "all">("project");
  const { scope, options } = agendaSwitch(m, current, selected);
  useSyncExternalStore(zenReading.subscribe, () => zenReading.snapshot().agendaHost);
  useSyncExternalStore(zenReading.subscribe, () => zenReading.snapshot().agendaDigest);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [query, setQuery] = useState("");

  const reset = () => {
    setExpanded(null);
  };
  const { items, subtitle, host, digest, known } = agendaMenu(
    m,
    zenReading,
    useAtomValue(workspaceConnections.environmentsAtom),
    reset,
  );
  const selectScope = (value: "project" | "all") => {
    reset();
    zenReading.setAgendaHost(null);
    setSelected(value);
  };
  const search = (text: string) => {
    reset();
    setQuery(text);
  };
  const { visible: scoped, source } = agendaView(
    data.rows,
    scope,
    current,
    useVisibleThreadShells(),
    data.hosts,
  );
  const visible = filterAgenda(scoped, host, query);
  const now = useNowMinuteMs();
  const insets = useSafeAreaInsets();
  useHardwareBack(expanded !== null, () => {
    setExpanded(null);
    return true;
  });
  const keys = reviewQueue(visible.filter((row) => row.kind !== "decide" || source(row)));
  const review = () =>
    navigation.dispatch(StackActions.push("AgendaReview", { keys, scope, current }));
  const active = visible.find((row) => row.key === expanded);
  return (
    <View className="flex-1" style={{ backgroundColor: colors.bg }}>
      <AppBar
        title={gt`Agenda`}
        subtitle={subtitle}
        search={{
          value: query,
          onChangeText: search,
          placeholder: gt`Search`,
          mode: "collapsible",
        }}
        menus={[
          {
            title: gt`More`,
            icon: "ellipsis",
            items: [
              {
                id: "suggestions",
                icon: "text.bubble.fill",
                title: m(suggestionsTitle),
                onPress: () =>
                  navigation.dispatch(
                    StackActions.push("AgendaSuggestions", { scope, current, host }),
                  ),
              },

              ...items,
            ],
          },
        ]}
        onBack={() => (expanded ? setExpanded(null) : navigation.goBack())}
        actions={
          keys.length
            ? [{ accessibilityLabel: gt`Review`, icon: "play.fill", onPress: review }]
            : []
        }
      />
      {current && (
        <View className="px-4 py-1">
          <SegmentedControl options={options} selected={scope} onSelect={selectScope} />
        </View>
      )}
      {data.unavailable
        .filter(
          ({ environmentId }) =>
            (scope === "all" || current?.environmentId === environmentId) &&
            (!host || host === environmentId),
        )
        .map(({ environmentId, host }) => (
          <Text key={environmentId} className="px-4 py-2">{gt`Unavailable: ${{ host }}`}</Text>
        ))}
      <LegendList
        renderScrollComponent={NativeScrollView}
        key={JSON.stringify([scope, host, digest])}
        data={visible}
        extraData={expanded}
        keyExtractor={(row) => row.key}
        estimatedItemSize={64}
        contentContainerStyle={{ paddingBottom: insets.bottom + 16 }}
        ListEmptyComponent={
          <Text className="p-4">{data.known && known ? gt`No items` : gt`Unavailable`}</Text>
        }
        renderItem={({ item: row, index }) => {
          const section = agendaSection(row),
            open = row.key === expanded;
          const detail = agendaDetail(row, now, locale),
            owner = source(row),
            original = source(row, true);
          const color = [colors.gold, colors.mint, colors.muted, colors.zen, colors.muted][section];
          const link = (thread: typeof owner) =>
            thread ? (
              <Pressable
                accessibilityRole="link"
                className="min-h-[48px] justify-center"
                onPress={() => {
                  if (!readEnvironmentScope(thread.environmentId, AuthOrchestrationReadScope))
                    return;
                  startOpeningEnvironmentThread(thread.environmentId, thread.id);
                  navigation.dispatch(
                    StackActions.push("Thread", {
                      environmentId: thread.environmentId,
                      threadId: thread.id,
                    }),
                  );
                }}
              >
                <Text style={{ color: colors.zen }}>{thread.title}</Text>
              </Pressable>
            ) : (
              <Text>{gt`Source unavailable`}</Text>
            );
          return (
            <View>
              {(index === 0 || agendaSection(visible[index - 1]!) !== section) && (
                <Text
                  className="px-4 py-2"
                  style={{ color: colors.muted, backgroundColor: colors.panel, fontSize: 13 }}
                >
                  {m(agendaSections[section]!)}
                </Text>
              )}
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ expanded: open }}
                className="min-h-[48px] flex-row items-center gap-3 px-4 py-2"
                onPress={() => setExpanded(open ? null : row.key)}
              >
                <SymbolView
                  name={
                    digest
                      ? open
                        ? "chevron.down"
                        : "chevron.right"
                      : ZEN_TYPE_ICONS[
                          row.kind === "request"
                            ? "owed"
                            : row.kind === "held"
                              ? "status"
                              : row.kind
                        ]
                  }
                  size={16}
                  tintColor={color}
                />
                <View className="flex-1">
                  <Text numberOfLines={open ? 0 : 2}>{row.text}</Text>
                  {!open &&
                    (!digest || index === 0 || agendaSection(visible[index - 1]!) !== section) &&
                    (row.waitingFor || detail.context || detail.changes[0]) && (
                      <Text numberOfLines={1} style={{ color: colors.muted, fontSize: 13 }}>
                        {row.waitingFor ?? detail.context ?? detail.changes[0]}
                      </Text>
                    )}
                </View>
                <Text style={{ color: colors.muted, fontSize: 12 }}>
                  {age((now - Date.parse(row.at)) / 60000)}
                </Text>
              </Pressable>
              {open && (
                <View className="gap-2 px-4 pb-4 pl-11">
                  <Text style={{ color }}>
                    {row.runtime ? typeLabel(row.runtime.type) : m(agendaLabels[row.kind])}{" "}
                    {detail.eta}
                  </Text>
                  {detail.tick && <Tick tick={detail.tick} />}
                  {link(owner)}
                  {owner && row.visuals.length > 0 && <AgendaVisual row={row} />}
                  {detail.context && <Text>{detail.context}</Text>}
                  {detail.changes.length > 0 && (
                    <Text className="font-t3-medium">{gt`What changed?`}</Text>
                  )}
                  {detail.changes.map((line) => (
                    <Text key={line}>{line}</Text>
                  ))}
                  {detail.original && (
                    <>
                      <Text className="font-t3-medium">{gt`Original request`}</Text>
                      <Text className="border-l-2 pl-2" style={{ borderColor: colors.line }}>
                        {detail.original}
                      </Text>
                      {original && row.messageId && row.requestId ? (
                        <SourceExcerpt
                          key={JSON.stringify([row.key, row.sourceRevision, row.messageId])}
                          row={row}
                        />
                      ) : original ? (
                        link(null)
                      ) : null}
                      {original !== owner && link(original)}
                    </>
                  )}
                </View>
              )}
            </View>
          );
        }}
      />
      {active && active.available && (agendaSection(active) <= 1 || !!active.deliveryFailures) && (
        <AgendaDock
          key={active.key}
          row={active}
          close={() => setExpanded((key) => (key === active.key ? null : key))}
        />
      )}
    </View>
  );
}

function SourceExcerpt({ row }: { row: AgendaRow }) {
  const registry = useContext(RegistryContext);
  const [text, setText] = useState<string | null | undefined>();
  const controller = useRef<AbortController | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancel a pending read on collapse or revision change
  useEffect(() => () => controller.current?.abort(), []);
  const read = async () => {
    if (!readEnvironmentScope(row.environmentId, AuthOrchestrationReadScope)) return;
    controller.current?.abort();
    const current = new AbortController();
    controller.current = current;
    setText("");
    const result = await controls.source(registry, row, current.signal);
    if (
      !current.signal.aborted &&
      readEnvironmentScope(row.environmentId, AuthOrchestrationReadScope)
    )
      setText(result || null);
  };
  const gt = useGT(),
    colors = useZenColors();
  return (
    <Pressable
      className="min-h-[48px] justify-center"
      onPress={() => {
        if (text === undefined || text === null) void read();
        else {
          controller.current?.abort();
          setText(undefined);
        }
      }}
    >
      <Text style={{ color: colors.zen }}>
        {text === undefined
          ? gt`Original message`
          : text === null
            ? gt`Source unavailable`
            : text || gt`Loading…`}
      </Text>
    </Pressable>
  );
}
function AgendaDock(props: { row: AgendaRow; close: () => void }) {
  const secret = agendaSecret(props.row);
  if (secret)
    return <LapsedSecretControls key={props.row.key} info={secret} topic={props.row.key} />;
  if (props.row.runtime && props.row.threadId)
    return (
      <RuntimeDock
        item={props.row.runtime}
        environmentId={props.row.environmentId}
        threadId={props.row.threadId}
        title={props.row.title ?? props.row.text}
      />
    );
  return <InfoDock {...props} />;
}
function InfoDock({ row, close }: { row: AgendaRow; close: () => void }) {
  const registry = useContext(RegistryContext);
  const { key } = row;
  const state = useSyncExternalStore(zenReading.subscribe, zenReading.snapshot);
  const option = state.choices[key],
    reply = state.replies?.[key] ?? "";
  const pending = useSyncExternalStore(controls.subscribe, () => controls.pending(key));
  const canAct = useEnvironmentScope(row.environmentId, AuthOrchestrationOperateScope);
  const locked = pending || !canAct;
  const disabled =
    locked ||
    ((row.kind === "decide" || row.deliveryFailures !== null) &&
      !agendaSubmission(row, option, reply));
  const ref = useRef<ComposerEditorHandle>(null);
  const pick = (value: string) => {
    if (locked) return;
    zenReading.choose(key, value === option ? null : value);
    if (value === option) ref.current?.focus();
  };
  const submit = async () => {
    if (!disabled && (await controls.submit(registry, row))) close();
  };
  const status = state.delivery?.[key]?.state;
  const gt = useGT(),
    colors = useZenColors(),
    insets = useSafeAreaInsets();
  return (
    <View
      style={{ maxHeight: "54%", paddingBottom: insets.bottom, backgroundColor: colors.panel }}
      className="px-3"
    >
      {row.kind === "decide" && (
        <ScrollView keyboardShouldPersistTaps="handled">
          {row.options?.map((value) => (
            <Pressable
              key={value}
              accessibilityRole="button"
              accessibilityState={{ selected: option === value }}
              disabled={locked}
              onPress={() => pick(value)}
              className="min-h-[48px] justify-center rounded-xl px-2"
              style={{ backgroundColor: value === option ? colors.selected : colors.panel }}
            >
              <Text style={{ color: value === option ? colors.mint : colors.ink }}>{value}</Text>
            </Pressable>
          ))}
        </ScrollView>
      )}
      {row.deliveryFailures !== null && <Text>{gt`Delivery unknown`}</Text>}
      {status && (
        <Text style={{ color: colors.red }}>
          {status === "unconfirmed" ? gt`Delivery unknown` : gt`Failed`}
        </Text>
      )}
      <View className="flex-row items-center gap-2">
        {row.url && isWebUrl(row.url) && (
          <Pressable
            className="min-h-[48px] justify-center"
            onPress={() => void tryOpenExternalUrl(row.url!)}
          >
            <Text style={{ color: colors.zen }}>{gt`Open`}</Text>
          </Pressable>
        )}
        {row.kind === "decide" && (
          <ComposerEditor
            ref={ref}
            value={reply}
            editable={!locked}
            onChangeText={(value) => zenReading.reply(key, value)}
            onSubmit={() => void submit()}
            enterBehavior="send"
            submitTitle={gt`Send answer`}
            style={{ height: 48, flex: 1 }}
            contentInsetVertical={8}
            maxInputChars={4000}
            placeholder={option ? gt`Add a note` : gt`Your own answer`}
          />
        )}
        {row.step !== "phone" && (
          <Pressable
            disabled={disabled}
            onPress={() => void submit()}
            className="min-h-[48px] justify-center px-2"
          >
            <Text style={{ color: disabled ? colors.muted : colors.zen }}>
              {pending
                ? gt`Sending…`
                : row.deliveryFailures
                  ? gt`Retry`
                  : row.kind === "act"
                    ? gt`Done`
                    : row.kind === "decide"
                      ? gt`Send answer`
                      : gt`Mark as seen`}
            </Text>
          </Pressable>
        )}
      </View>
    </View>
  );
}

function AgendaVisual({ row }: { row: AgendaRow }) {
  const option = useSyncExternalStore(
    zenReading.subscribe,
    () => zenReading.snapshot().choices[row.key],
  );
  const page = row.visuals[agendaVisualIndex(row, option)];
  const colors = useZenColors();
  const { width } = useWindowDimensions();
  return page && row.threadId ? (
    <ThreadHtmlRender
      key={page.attachmentId}
      render={page}
      frameWidth={Math.max(1, width - 60)}
      environmentId={row.environmentId}
      threadId={row.threadId}
      iconColor={colors.zen}
    />
  ) : null;
}

export function AgendaReviewScreen({ route }: StaticScreenProps<AgendaReviewParams>) {
  const [details, setDetails] = useState<string | null>(null);

  const { keys, scope, current } = route.params;
  const typeLabel = useTypeLabel();
  const gt = useGT(),
    colors = useZenColors();
  const navigation = useNavigation();
  const shells = useVisibleThreadShells();
  const now = useNowMinuteMs();
  const locale = useLocale();
  const data = useAtomValue(agendaAtom);
  const { source, visible: rows } = agendaView(data.rows, scope, current, shells, data.hosts);
  const [index, setIndex] = useState(0);
  const eligible = rows.filter((row) => row.kind !== "decide" || source(row));
  const row = eligible.find((r) => r.key === keys[index] && r.available && agendaSection(r) <= 1);
  const previous = reviewStep(eligible, keys, index, -1);
  const next = reviewStep(eligible, keys, index, 1);
  const advance = () => {
    if (next === null) navigation.goBack();
    else setIndex(next);
  };
  const detail = row && agendaDetail(row, now, locale);
  const owner = row && source(row);
  const items = [
    ...(previous === null
      ? []
      : [
          {
            id: "previous",
            title: gt`Previous`,
            icon: "chevron.left",
            onPress: () => setIndex(previous),
          },
        ]),
    { id: "later", title: gt`Later`, icon: "chevron.right", onPress: advance },
    { id: "queue", title: gt`Queue`, icon: "list.bullet", onPress: () => navigation.goBack() },
  ];

  return (
    <View className="flex-1" style={{ backgroundColor: colors.bg }}>
      <AppBar
        title={row?.title ?? gt`Unavailable`}
        onBack={() => navigation.goBack()}
        menus={[{ title: gt`More`, icon: "ellipsis", items }]}
      />
      <Fragment key={row?.key ?? "missing"}>
        <ScrollView className="flex-1" keyboardShouldPersistTaps="handled">
          {row && detail && (
            <View className="gap-3 px-4 py-2">
              <Text style={{ color: colors.muted }}>
                {row.runtime ? typeLabel(row.runtime.type) : m(agendaLabels[row.kind])} {detail.eta}
              </Text>
              <Text className="font-t3-medium">{row.text}</Text>
              {detail.tick && <Tick tick={detail.tick} />}
              {owner && <Text style={{ color: colors.muted }}>{owner.title}</Text>}
              {owner && row.visuals.length > 0 && <AgendaVisual row={row} />}
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ expanded: details === row.key }}
                className="min-h-12 justify-center"
                onPress={() => setDetails(details === row.key ? null : row.key)}
              >
                <Text style={{ color: colors.zen }}>{gt`Details`}</Text>
              </Pressable>
              {details === row.key && (
                <>
                  {detail.context && <Text>{detail.context}</Text>}
                  {detail.changes.length > 0 && (
                    <Text className="font-t3-medium">{gt`What changed?`}</Text>
                  )}
                  {detail.changes.map((line) => (
                    <Text key={line}>{line}</Text>
                  ))}
                  {detail.original && (
                    <>
                      <Text className="font-t3-medium">{gt`Original request`}</Text>
                      <Text>{detail.original}</Text>
                    </>
                  )}
                  {source(row, true) && row.messageId && (
                    <SourceExcerpt
                      key={JSON.stringify([row.key, row.sourceRevision, row.messageId])}
                      row={row}
                    />
                  )}
                </>
              )}
            </View>
          )}
        </ScrollView>
        {row && <AgendaDock row={row} close={advance} />}
      </Fragment>
    </View>
  );
}

function RuntimeDock({
  item,
  environmentId,
  threadId,
}: {
  item: ZenRowItem;
  environmentId: EnvironmentId;
  threadId: ThreadId;
  title: string;
}) {
  const navigation = useNavigation(),
    gt = useGT(),
    colors = useZenColors();
  const insets = useSafeAreaInsets();
  const open = () => {
    if (!readEnvironmentScope(environmentId, AuthOrchestrationReadScope)) return;
    startOpeningEnvironmentThread(environmentId, threadId);
    navigation.dispatch(StackActions.push("Thread", { environmentId, threadId }));
  };
  return (
    <ScrollView
      style={{ maxHeight: "54%" }}
      contentContainerStyle={{ paddingHorizontal: 12, paddingBottom: insets.bottom }}
    >
      <ZenRowControls thread={{ environmentId, threadId }} item={item} />
      <Pressable className="min-h-[48px] justify-center" onPress={open}>
        <Text style={{ color: colors.zen }}>{gt`Open thread`}</Text>
      </Pressable>
    </ScrollView>
  );
}

const sessions = candidateSessions(serverEnvironment);
export function AgendaSuggestionsScreen({ route }: StaticScreenProps<AgendaSuggestionsParams>) {
  const navigation = useNavigation(),
    params = route.params;
  const colors = useZenColors(),
    insets = useSafeAreaInsets();
  const now = useNowMinuteMs(),
    compact = useCompactAge();
  const age = (at: string) => compact((now - Date.parse(at)) / 60000);
  const projects = useProjects(),
    shells = useVisibleThreadShells();
  const routeKey = useRoute().key;
  const push = () =>
    navigation.dispatch(
      StackActions.push("AgendaSuggestions", { ...params, sessionKey: routeKey }),
    );
  const data = useAtomValue(agendaAtom);
  const environments = useAtomValue(workspaceConnections.environmentsAtom);
  const feeds = suggestionFeeds(params, environments, shells);
  const session = useAtomValue(sessions(params.sessionKey ?? routeKey));
  const state = useSyncExternalStore(session.subscribe, session.snapshot);
  const detailPage = params.sessionKey !== undefined;
  const writable = useEnvironmentScope(
    state.detail?.items[0]?.ref.environmentId ?? null,
    AuthOrchestrationOperateScope,
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the mounted list owns the live subscriptions while its detail is pushed
  useEffect(() => {
    if (!detailPage) session.sync(feeds, data.hosts);
  }, [session, feeds, data.hosts, detailPage]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a native pop releases the excerpt and cancels pending reads
  useEffect(() => (detailPage ? session.close : undefined), [detailPage, session]);
  const subtitle = [
    m(agendaScopes[params.scope === "all" ? "all" : "project"]),
    params.host ? agendaHosts(environments).find((h) => h.id === params.host)?.title : null,
  ]
    .filter(Boolean)
    .join(" · ");
  const controls = suggestionControls(
    m,
    session,
    state,
    feeds,
    data.hosts,
    new Map(projects.map((p) => [JSON.stringify([p.environmentId, p.id]), p.title])),
    detailPage,
    writable,
    (ref) => {
      if (session.snapshot().busy) return;
      void session.open(ref);
      push();
    },
    age,
  );
  return (
    <View className="flex-1" style={{ backgroundColor: colors.bg }}>
      <AppBar title={m(suggestionsTitle)} subtitle={subtitle} onBack={() => navigation.goBack()} />
      <LegendList
        renderScrollComponent={NativeScrollView}
        data={controls}
        keyExtractor={(row) => row.key}
        contentContainerStyle={{ paddingBottom: insets.bottom + 16 }}
        renderItem={({ item: { title, subtitle: label, press, selected, body } }) => {
          const content = (
            <View className="flex-1 gap-1 px-4 py-2">
              {label && <Text style={{ fontSize: 13, color: colors.muted }}>{label}</Text>}
              <Text
                selectable={!!body}
                style={{
                  fontSize: body ? 16 : 15,
                  color: selected ? colors.mint : press && !state.busy ? colors.zen : colors.ink,
                }}
              >
                {title}
              </Text>
            </View>
          );
          return press ? (
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ selected, disabled: state.busy }}
              disabled={state.busy}
              className="min-h-[48px] flex-row items-center"
              style={{ backgroundColor: selected ? colors.selected : colors.bg }}
              onPress={press}
            >
              {content}
              {selected && <SymbolView name="checkmark" size={16} tintColor={colors.mint} />}
            </Pressable>
          ) : (
            <View className="flex-row">{content}</View>
          );
        }}
      />
    </View>
  );
}
